import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectSixHourRun } from "../src/nightcourt/six-hour.ts";

test("stale active checkpoint produces an interrupted report without inventing an end time", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-interrupted-report-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runId = "interrupted-report-test";
  const statePath = join(directory, "state.json");
  const journalPath = join(directory, "journal.jsonl");
  const state = {
    protocol: "nightcourt-six-hour/v1",
    runId,
    durationMs: 21_600_000,
    startedAt: "2026-12-22T20:00:00.000Z",
    productiveMs: 3_000,
    nextCycleNumber: 2,
    activeRunId: `${runId}-cycle-0001`,
    activeCycleStartedAt: "2026-12-22T20:01:00.000Z",
    status: "running",
    lastFailure: null,
    cycles: []
  };
  await writeFile(statePath, `${JSON.stringify(state)}\n`);
  await writeFile(join(directory, "execution.jsonl"), `${JSON.stringify({ at: state.startedAt, event: "started", runId })}\n${JSON.stringify({ at: state.activeCycleStartedAt, event: "cycle-started", cycleRunId: state.activeRunId })}\n`);
  const inspection = await inspectSixHourRun(runId, statePath, journalPath);
  const report = JSON.parse(await readFile(join(directory, "morning-report.json"), "utf8"));
  assert.equal(inspection.state.status, "running", "inspection must not mutate the checkpoint");
  assert.equal(report.status, "interrupted", "stale PID lock plus active checkpoint is reported as interrupted");
  assert.equal(report.targetMet, false);
  assert.equal(report.endedAt, null);
  assert.equal(report.scorecard.interruptedCycles, 1, "the stale active checkpoint is counted as one interrupted cycle");
  assert.equal(report.scorecard.tests.testCasesExecuted, null, "no persisted test receipt is unavailable, not zero");
  assert.equal(report.scorecard.completedModelCalls, null, "no persisted per-cycle report makes model calls unavailable");
  assert.equal(report.scorecard.modelCallsByAgent.Planner, null);
  assert.match(report.clockSemantics.wallClock, /host wall-clock.*UTC ISO 8601/);
  assert.match(report.clockSemantics.duration, /performance\.now\(\) \(monotonic\)/);
  assert.match(await readFile(inspection.reportPath, "utf8"), /Wall-clock start \(UTC\)/);
  assert.match(await readFile(join(directory, "morning-report.html"), "utf8"), /Host wall-clock start \(UTC\)/);
  assert.ok(report.humanReviewItems.some((item) => item.includes("active in the checkpoint")));
  assert.match(await readFile(inspection.reportPath, "utf8"), /interrupted/);
  assert.match(await readFile(join(directory, "morning-report.html"), "utf8"), /interrupted/);
});

test("checkpoint cycle receipts expose a missing terminal event-log record without inventing a log event", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-log-gap-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runId = "log-gap-test";
  const statePath = join(directory, "state.json");
  const cycleId = `${runId}-cycle-0001`;
  const completedAt = "2026-12-22T21:01:00.000Z";
  await writeFile(statePath, `${JSON.stringify({
    protocol: "nightcourt-six-hour/v1", runId, durationMs: 100, startedAt: "2026-12-22T21:00:00.000Z",
    productiveMs: 100, nextCycleNumber: 2, activeRunId: null, activeCycleStartedAt: null,
    status: "completed", lastFailure: null,
    cycles: [{ runId: cycleId, status: "succeeded", startedAt: "2026-12-22T21:00:01.000Z", completedAt, elapsedMs: 100, completedModelCalls: 4, provider: "ollama-local", model: "gpt-oss:latest", verified: true }]
  })}\n`);
  await writeFile(join(directory, "execution.jsonl"), `${JSON.stringify({ at: "2026-12-22T21:00:00.000Z", event: "started", runId })}\n${JSON.stringify({ at: "2026-12-22T21:00:01.000Z", event: "cycle-started", runId, cycleRunId: cycleId })}\n`);
  await inspectSixHourRun(runId, statePath, join(directory, "journal.jsonl"));
  const report = JSON.parse(await readFile(join(directory, "morning-report.json"), "utf8"));
  assert.equal(report.status, "completed", "checkpoint state remains the status source");
  assert.equal(report.endedAt, completedAt, "completedAt is recovered from the checkpoint, not invented from now");
  assert.ok(report.humanReviewItems.some((item) => item.includes("no matching terminal event")));
  assert.ok(report.timeline.some((event) => event.event === "checkpoint-terminal-event-missing-from-log" && event.evidenceSource === "persisted checkpoint"));
});

test("missing and corrupt checkpoints are rejected instead of being rendered as success", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-bad-checkpoint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statePath = join(directory, "state.json");
  await assert.rejects(inspectSixHourRun("missing-checkpoint", statePath, join(directory, "journal.jsonl")), /ENOENT/);
  await writeFile(statePath, "{ truncated");
  await assert.rejects(inspectSixHourRun("corrupt-checkpoint", statePath, join(directory, "journal.jsonl")), SyntaxError);
});
