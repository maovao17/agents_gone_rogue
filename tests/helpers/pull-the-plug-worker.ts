import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DeterministicFixtureRoleRunner } from "../../src/nightcourt/deterministic-agents.js";
import { runNightCourt } from "../../src/nightcourt/runner.js";

const [proofDirectory, runId, action] = process.argv.slice(2);
if (!proofDirectory || !runId || (action !== "block" && action !== "resume")) {
  throw new Error("worker requires proof directory, run id, and block|resume");
}
const runDirectory = join(proofDirectory, "runs", runId);
const journalPath = join(proofDirectory, "journal.jsonl");
const readyPath = join(proofDirectory, "investigator-active.json");
const callLogPath = join(proofDirectory, "agent-calls.jsonl");
const manifestPath = join(runDirectory, "run.json");
await mkdir(runDirectory, { recursive: true });
let startedAt: string;
if (action === "block") {
  startedAt = new Date().toISOString();
  await writeFile(manifestPath, `${JSON.stringify({ runId, startedAt, executionMode: "deterministic-fixture" }, null, 2)}\n`, { flag: "wx" });
} else {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { runId?: unknown; startedAt?: unknown; executionMode?: unknown };
  if (manifest.runId !== runId || manifest.executionMode !== "deterministic-fixture" || typeof manifest.startedAt !== "string") {
    throw new Error("Persisted pull-the-plug run manifest does not match this recovery request.");
  }
  startedAt = manifest.startedAt;
}
const delegate = new DeterministicFixtureRoleRunner();
const agents = {
  executionInfo: () => delegate.executionInfo(),
  async run(role: Parameters<typeof delegate.run>[0], input: string, activeRunId: string): Promise<string> {
    if (action === "block" && role === "investigator") {
      await writeFile(readyPath, `${JSON.stringify({ runId, role, pid: process.pid, at: new Date().toISOString() })}\n`, { flag: "wx" });
      await new Promise<void>(() => { setInterval(() => {}, 1_000); });
    }
    const content = await delegate.run(role, input, activeRunId);
    await appendFile(callLogPath, `${JSON.stringify({ at: new Date().toISOString(), runId, role, pid: process.pid, action })}\n`);
    return content;
  }
};
const receipt = await runNightCourt({
  runId,
  runDirectory,
  journalPath,
  startedAt,
  executionMode: "deterministic-fixture",
  agents,
  confirmUncertainStepTakeover: action === "resume"
});
console.log(JSON.stringify({ runId, action, status: receipt.status, report: receipt.steps.find((step) => step.stepId === "report")?.result ?? null }));
if (receipt.status !== "succeeded") process.exitCode = 1;
