import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectSixHourRun, runSixHourTribunal } from "../src/nightcourt/six-hour.ts";

function liveAgents() {
  return {
    executionInfo: () => ({ mode: "live-model", provider: "ollama-local", model: "gpt-oss:latest", completedModelCalls: 0 }),
    async run() {
      throw new Error("Cycle runner stub must own calls in these supervisor-only tests.");
    }
  };
}

async function successfulCycleReceipt(runId, runDirectory) {
  const jsonPath = join(runDirectory, "report.json");
  await mkdir(runDirectory, { recursive: true });
  await writeFile(jsonPath, JSON.stringify({
    scorecard: { testInvocations: 4, testCasesExecuted: 10, regressionTestsAdded: 1, mutantsApplied: 1, mutantsKilled: 1 },
    verdict: { verified: true, sourceRestored: true, cleanImprovedSuitePassed: true },
    agents: ["Planner", "Investigator", "Repairer", "Verifier"].map((role) => ({ role, execution: { callStatus: "completed" } }))
  }));
  return {
    status: "succeeded",
    steps: [{
      stepId: "report",
      status: "succeeded",
      result: {
        jsonPath,
        verdict: { verified: true },
        execution: { mode: "live-model", provider: "ollama-local", model: "gpt-oss:latest", completedModelCalls: 4 }
      }
    }]
  };
}

function inputFor(directory, runId, extras = {}) {
  return {
    runId,
    statePath: join(directory, "state.json"),
    journalPath: join(directory, "journal.jsonl"),
    runsDirectory: join(directory, "cycles"),
    executionMode: "live-model",
    agents: liveAgents(),
    now: () => new Date("2026-12-22T21:00:00.000Z"),
    ...extras
  };
}

test("six-hour duration accrues completed tribunal time without an idle wait loop", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-six-duration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let monotonic = 0;
  const cycleIds = [];
  const result = await runSixHourTribunal(inputFor(directory, "duration-test", {
    durationMs: 25,
    monotonicNow: () => monotonic,
    runCycle: async ({ runId, runDirectory }) => {
      cycleIds.push(runId);
      monotonic += 12;
      return successfulCycleReceipt(runId, runDirectory);
    }
  }));
  assert.equal(result.state.status, "completed");
  assert.equal(result.state.productiveMs, 36);
  assert.equal(result.state.cycles.length, 3);
  assert.deepEqual(cycleIds, ["duration-test-cycle-0001", "duration-test-cycle-0002", "duration-test-cycle-0003"]);
  const report = await readFile(result.reportPath, "utf8");
  assert.match(report, /Six-hour target met: \*\*true\*\*/);
  assert.match(report, /Six-Hour Morning Handover/);
  const jsonPath = join(directory, "morning-report.json");
  const htmlPath = join(directory, "morning-report.html");
  const machine = JSON.parse(await readFile(jsonPath, "utf8"));
  const htmlReport = await readFile(htmlPath, "utf8");
  assert.equal(machine.runId, "duration-test");
  assert.equal(machine.targetMet, true);
  assert.match(htmlReport, /Six-Hour Docket/);
  assert.match(htmlReport, /duration-test-cycle-0001/);
  assert.equal(machine.scorecard.tests.testCasesExecuted, 30);
  assert.equal(machine.scorecard.modelCallsByAgent.Planner, 3);
});

test("checkpoint recovery reuses the interrupted cycle id and preserves prior completed cycles", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-six-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let monotonic = 0;
  let interrupted = false;
  const cycleIds = [];
  const takeoverFlags = [];
  const runCycle = async ({ runId, runDirectory, confirmUncertainStepTakeover }) => {
    cycleIds.push(runId);
    takeoverFlags.push(confirmUncertainStepTakeover);
    if (runId.endsWith("cycle-0002") && !interrupted) {
      interrupted = true;
      throw new Error("simulated process interruption after checkpoint");
    }
    monotonic += 10;
    return successfulCycleReceipt(runId, runDirectory);
  };
  const initial = inputFor(directory, "recovery-test", { durationMs: 20, monotonicNow: () => monotonic, runCycle });
  const paused = await runSixHourTribunal(initial);
  assert.equal(paused.state.status, "paused");
  assert.equal(paused.state.productiveMs, 10);
  assert.equal(paused.state.activeRunId, "recovery-test-cycle-0002");
  const persisted = JSON.parse(await readFile(paused.statePath, "utf8"));
  assert.equal(persisted.cycles[0].runId, "recovery-test-cycle-0001");

  const resumed = await runSixHourTribunal({ ...initial, resume: true });
  assert.equal(resumed.state.status, "completed");
  assert.equal(resumed.state.productiveMs, 20);
  assert.deepEqual(cycleIds, ["recovery-test-cycle-0001", "recovery-test-cycle-0002", "recovery-test-cycle-0002"]);
  assert.equal(takeoverFlags[2], true);
  assert.equal(resumed.state.cycles.filter((cycle) => cycle.status === "succeeded").length, 2);
  const resumedReport = JSON.parse(await readFile(join(directory, "morning-report.json"), "utf8"));
  assert.equal(resumedReport.resumed, true);
  assert.equal(resumedReport.scorecard.recoveries, 1);
  assert.equal(resumedReport.scorecard.recoveryAttempts, 1);
  assert.equal(resumedReport.scorecard.successfulRecoveries, 1);
  assert.match(await readFile(resumed.reportPath, "utf8"), /Recovery attempts \/ successful recoveries: 1 \/ 1/);
});

test("Ollama/repair-cycle failure pauses with evidence and resume starts a new durable cycle", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-six-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let monotonic = 0;
  const cycleIds = [];
  const first = inputFor(directory, "failure-test", {
    durationMs: 10,
    monotonicNow: () => monotonic,
    runCycle: async ({ runId }) => {
      cycleIds.push(runId);
      return { status: "failed", steps: [{ stepId: "repair", status: "failed", error: "Ollama unavailable or malformed repair JSON" }] };
    }
  });
  const paused = await runSixHourTribunal(first);
  assert.equal(paused.state.status, "paused");
  assert.match(paused.state.lastFailure, /Ollama unavailable or malformed/);
  assert.equal(paused.state.cycles[0].status, "failed");
  assert.equal(paused.state.activeRunId, null);
  const failedReport = JSON.parse(await readFile(join(directory, "morning-report.json"), "utf8"));
  assert.equal(failedReport.status, "paused");
  assert.equal(failedReport.failures[0].error, "Ollama unavailable or malformed repair JSON");
  assert.ok(failedReport.humanReviewItems.length > 0);

  const resumed = await runSixHourTribunal({
    ...first,
    resume: true,
    runCycle: async ({ runId, runDirectory }) => {
      cycleIds.push(runId);
      monotonic += 10;
      return successfulCycleReceipt(runId, runDirectory);
    }
  });
  assert.equal(resumed.state.status, "completed");
  assert.deepEqual(cycleIds, ["failure-test-cycle-0001", "failure-test-cycle-0002"]);
  assert.equal(resumed.state.cycles[1].status, "succeeded");
  const log = await readFile(resumed.executionLogPath, "utf8");
  assert.match(log, /"event":"cycle-failed"/);
  assert.match(log, /"event":"resumed"/);
});
