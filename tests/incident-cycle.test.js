import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { DeterministicFixtureRoleRunner } from "../src/nightcourt/deterministic-agents.ts";
import { runNightCourt } from "../src/nightcourt/runner.ts";
import { applyKnownMutation, prepareWorkspace } from "../src/nightcourt/workspace.ts";

test("deterministic tribunal journals the full incident and Chronicler writes an evidence-backed report", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-cycle-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runId = "deterministic-cycle-test";
  const runDirectory = join(directory, "runs", runId);
  const journalPath = join(directory, "journal.jsonl");
  const agents = new DeterministicFixtureRoleRunner();
  const input = {
    runId,
    runDirectory,
    journalPath,
    startedAt: "2026-01-02T03:04:05.000Z",
    executionMode: "deterministic-fixture",
    agents
  };

  const receipt = await runNightCourt(input);
  assert.equal(receipt.status, "succeeded");
  assert.deepEqual(agents.calls, ["planner", "investigator", "repairer", "verifier", "chronicler"]);

  const journal = new FileOmegaDurableTaskJournalStore(journalPath, { maxTerminalRecords: Infinity });
  const records = await journal.list({ taskId: `nightcourt-${runId}`, epochId: runId });
  assert.equal(records.length, 10);
  assert.ok(records.every((record) => record.status === "succeeded"));
  assert.equal(records.find((record) => record.stepId === "planner").input.role, "planner");
  assert.deepEqual(records.find((record) => record.stepId === "investigator").input.sources, ["baseline", "mutant"]);
  assert.ok(records.find((record) => record.stepId === "investigator").result.content.length > 0);
  assert.equal(records.find((record) => record.stepId === "report").result.verdict.verified, true);
  const result = (stepId) => records.find((record) => record.stepId === stepId)?.result;
  const baseline = result("baseline");
  const mutant = result("mutant");
  const repaired = result("repair");
  const killed = result("mutant-with-regression");
  const clean = result("restore-clean");
  const verdict = result("verifier");
  const reportStep = result("report");

  assert.equal(baseline.exitCode, 0);
  assert.equal(mutant.mutation.status, "applied");
  assert.equal(mutant.tests.exitCode, 0);
  assert.equal(repaired.regressionCase.age, 18);
  assert.equal(killed.killed, true);
  assert.notEqual(killed.receipt.exitCode, 0);
  assert.equal(clean.tests.exitCode, 0);
  assert.equal(verdict.verified, true);
  assert.equal(verdict.sourceRestored, true);
  assert.equal(reportStep.executionMode, "deterministic-fixture");

  const reportJson = JSON.parse(await readFile(reportStep.jsonPath, "utf8"));
  const reportMarkdown = await readFile(reportStep.markdownPath, "utf8");
  assert.equal(reportJson.verdict.verified, true);
  assert.equal(reportJson.baseline.exitCode, 0);
  assert.equal(reportJson.mutant.mutation.status, "applied");
  assert.match(reportMarkdown, /# NightCourt \| Morning Handover/);
  assert.match(reportMarkdown, /report.json/);
  assert.doesNotMatch(reportMarkdown, /\"baseline\":\{/);
  assert.match(reportMarkdown, /Verifier — completed/);
  assert.match(reportMarkdown, /Tribunal verdict: verified/);
  assert.doesNotMatch(reportMarkdown, /Overnight verdict|Overnight timeline/);
  assert.equal(reportJson.scorecard.mutantsKilled, 1);
  assert.equal(reportJson.scorecard.testCasesExecuted, 10, "all four persisted fixture test receipts should contribute case counts");
  assert.ok(reportJson.measuredElapsedMs >= 0);
  assert.match(reportJson.runtimeScope, /Monotonic duration/);
  assert.match(reportJson.clockSemantics.wallClock, /host wall-clock.*UTC ISO 8601/);
  assert.match(reportJson.clockSemantics.duration, /monotonic performance\.now\(\)/);
  assert.match(reportMarkdown, /Wall-clock start \(UTC\)/);
  assert.match(reportMarkdown, /Monotonic measured runtime/);
  assert.equal(reportJson.scorecard.completedModelCalls, 0);
  assert.equal(reportJson.recovery.resumed, false);
  const reportHtml = await readFile(reportStep.htmlPath, "utf8");
  assert.match(reportHtml, /NightCourt \| Morning Docket/);
  assert.match(reportHtml, /Expand raw persisted test receipts/);
  assert.match(reportHtml, /<details/);
  assert.doesNotMatch(reportHtml, /https?:\/\//);

  const priorCallCount = agents.calls.length;
  const replay = await runNightCourt(input);
  assert.equal(replay.status, "succeeded");
  assert.equal(agents.calls.length, priorCallCount, "successful durable activities must replay without rerunning role work");
});

test("recovery after the mutation side effect counts the already-applied mutant in the report", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-mutation-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runId = "mutation-recovery-test";
  const runDirectory = join(directory, "runs", runId);
  const workspace = await prepareWorkspace(runDirectory, runId);
  const initialMutation = await applyKnownMutation(workspace);
  assert.equal(initialMutation.status, "applied");

  const receipt = await runNightCourt({
    runId,
    runDirectory,
    journalPath: join(directory, "journal.jsonl"),
    startedAt: "2026-01-02T03:04:05.000Z",
    executionMode: "deterministic-fixture",
    agents: new DeterministicFixtureRoleRunner()
  });
  assert.equal(receipt.status, "succeeded");
  const mutantStep = receipt.steps.find((step) => step.stepId === "mutant");
  assert.equal(mutantStep.result.mutation.status, "already_applied");
  const report = JSON.parse(await readFile(receipt.steps.find((step) => step.stepId === "report").result.jsonPath, "utf8"));
  assert.equal(report.scorecard.mutantsApplied, 1);
  assert.equal(report.scorecard.mutantsKilled, 1);
});
