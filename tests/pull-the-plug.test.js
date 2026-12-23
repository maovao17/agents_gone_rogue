import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import test from "node:test";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const workerPath = fileURLToPath(new URL("./helpers/pull-the-plug-worker.ts", import.meta.url));

function startWorker(proofDirectory, runId, action) {
  return spawn(process.execPath, ["--import", "tsx", workerPath, proofDirectory, runId, action], {
    cwd: projectRoot,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

async function waitForFile(path, child, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, "utf8");
    } catch {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Worker exited before its in-progress marker (code=${child.exitCode}, signal=${child.signalCode}).`);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error("Timed out waiting for a real durable role step to enter execution.");
}

function waitForClose(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

function stepLineCount(lines, stepId) {
  return lines.map((line) => JSON.parse(line)).filter((record) => record.stepId === stepId).length;
}

test("pull-the-plug: SIGKILL an active Omega step, resume the same run, and preserve inspectable proof", async (t) => {
  const proofId = `pull-the-plug-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const proofDirectory = join(projectRoot, ".omega", "nightcourt", "recovery-proofs", proofId);
  const runId = `${proofId}-tribunal`;
  const readyPath = join(proofDirectory, "investigator-active.json");
  const callLogPath = join(proofDirectory, "agent-calls.jsonl");
  const journalPath = join(proofDirectory, "journal.jsonl");
  await mkdir(proofDirectory, { recursive: true });

  const original = startWorker(proofDirectory, runId, "block");
  let originalClosed = false;
  t.after(() => {
    if (!originalClosed) original.kill("SIGKILL");
  });
  const marker = JSON.parse(await waitForFile(readyPath, original));
  assert.equal(marker.runId, runId);
  assert.equal(marker.role, "investigator");
  const journal = new FileOmegaDurableTaskJournalStore(journalPath, { maxTerminalRecords: Infinity });
  const activeRecords = await journal.list({ taskId: `nightcourt-${runId}`, epochId: runId, stepId: "investigator" });
  assert.ok(activeRecords.some((record) => record.status === "started"), "the child process must be blocked inside a journaled active agent step");
  const before = await readFile(journalPath, "utf8");
  const beforeLines = before.trim().split("\n");
  assert.equal(stepLineCount(beforeLines, "planner"), 2, "Planner must have one started and one successful journal transition before the kill");
  const preKillCalls = (await readFile(callLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(preKillCalls.filter((call) => call.role === "planner").length, 1);

  const killedPid = original.pid;
  original.kill("SIGKILL");
  const killed = await waitForClose(original);
  originalClosed = true;
  assert.equal(killed.signal, "SIGKILL");
  await appendFile(join(proofDirectory, "proof-events.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), event: "process-killed", pid: killedPid, signal: killed.signal, runId, activeStep: "investigator", evidence: "Omega journal contains investigator status=started" })}\n`);

  const resumedProcess = startWorker(proofDirectory, runId, "resume");
  const resumedClose = await waitForClose(resumedProcess);
  assert.equal(resumedClose.code, 0, await readFile(journalPath, "utf8"));
  const finalRecords = await journal.list({ taskId: `nightcourt-${runId}`, epochId: runId });
  assert.ok(finalRecords.every((record) => record.status === "succeeded"));
  const after = await readFile(journalPath, "utf8");
  const afterLines = after.trim().split("\n");
  assert.equal(stepLineCount(afterLines, "prepare-workspace"), 2, "completed workspace preparation must not be rerun");
  assert.equal(stepLineCount(afterLines, "planner"), 2, "completed Planner output must replay from Omega, not call the role again");
  const calls = (await readFile(callLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(calls.filter((call) => call.role === "planner").length, 1);
  assert.equal(calls.filter((call) => call.role === "investigator").length, 1, "unfinished Investigator step is safely retried exactly once");

  const reportPath = join(proofDirectory, "runs", runId, "report.json");
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(report.executionMode, "deterministic-fixture", "this proof must not be mislabeled as live Ollama");
  assert.equal(report.recovery.resumed, true);
  assert.deepEqual(report.recovery.interruptedStepIds, ["investigator"]);
  assert.ok(report.recovery.replayedSuccessfulStepIds.includes("planner"));
  assert.equal(report.recovery.takeoverConfirmed, true);
  assert.ok(report.timeline.some((event) => event.kind === "recovery-takeover-confirmed"));
  assert.equal(report.verdict.verified, true);
  assert.equal(report.verdict.sourceRestored, true);
  assert.equal(report.verdict.cleanImprovedSuitePassed, true);
  assert.ok(report.baseline.exitCode === 0 && report.clean.tests.exitCode === 0);

  const repeatedResume = startWorker(proofDirectory, runId, "resume");
  const repeatedResumeClose = await waitForClose(repeatedResume);
  assert.equal(repeatedResumeClose.code, 0, "repeated resume of a completed run should be idempotent");
  const callsAfterRepeatedResume = (await readFile(callLogPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(callsAfterRepeatedResume.filter((call) => call.role === "planner").length, 1);
  assert.equal(callsAfterRepeatedResume.filter((call) => call.role === "investigator").length, 1);

  const proof = {
    protocol: "nightcourt-pull-the-plug-proof/v1",
    proofId,
    runId,
    executionMode: "deterministic-fixture (real child-process recovery; not live Ollama)",
    killedProcess: { pid: killedPid, signal: killed.signal },
    resumedProcess: { pid: resumedProcess.pid, status: resumedClose.code },
    activeStepAtKill: "investigator",
    checkpoint: journalPath,
    callLog: callLogPath,
    omegaRecordsAfterRecovery: finalRecords.map((record) => ({ stepId: record.stepId, status: record.status })),
    plannerCallCount: calls.filter((call) => call.role === "planner").length,
    investigatorCallCount: calls.filter((call) => call.role === "investigator").length,
    recovery: report.recovery,
    repeatedResume: { status: repeatedResumeClose.code === 0 ? "succeeded" : "failed", duplicateAgentCalls: false },
    deterministicVerdict: report.verdict,
    reportFiles: {
      json: reportPath,
      markdown: join(proofDirectory, "runs", runId, "report.md"),
      html: join(proofDirectory, "runs", runId, "report.html")
    }
  };
  await writeFile(join(proofDirectory, "pull-the-plug-proof.json"), `${JSON.stringify(proof, null, 2)}\n`);
  await writeFile(join(proofDirectory, "pull-the-plug-proof.md"), [
    "# NightCourt Pull-the-Plug Proof",
    "",
    `- Proof: \`${proofId}\``, `- Run: \`${runId}\``, "- Mode: deterministic fixture roles, real child processes and Omega Durable Task journal.",
    `- Killed PID ${killedPid} with SIGKILL while the Investigator journal step was started.`,
    `- Resumed the same run ID in PID ${resumedProcess.pid}; Planner's successful output replayed once, Investigator completed once.`,
    `- Deterministic verdict: verified=${report.verdict.verified}; sourceRestored=${report.verdict.sourceRestored}; cleanSuitePassed=${report.verdict.cleanImprovedSuitePassed}.`,
    "- This proves process/journal recovery, not interruption during a live Ollama request and not six-hour completion.",
    `- Journal: \`${journalPath}\``, `- Full JSON: \`pull-the-plug-proof.json\``,
    `- HTML report: \`${join(proofDirectory, "runs", runId, "report.html")}\``,
    ""
  ].join("\n"));
  await appendFile(join(proofDirectory, "proof-events.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), event: "recovery-verified", runId, resumedPid: resumedProcess.pid, verified: true, sourceRestored: true, cleanSuitePassed: true })}\n`);
  assert.ok(await readFile(join(proofDirectory, "pull-the-plug-proof.md"), "utf8"));
});
