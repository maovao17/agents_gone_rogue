import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOmegaRoleRunner } from "./agents.js";
import { DeterministicFixtureRoleRunner } from "./deterministic-agents.js";
import { readNightCourtModelConfig } from "./config.js";
import { runNightCourt } from "./runner.js";
import { inspectSixHourRun, requestSixHourStop, runSixHourTribunal, SIX_HOUR_DURATION_MS } from "./six-hour.js";
import { validateNightCourtStartup } from "./startup.js";
import { assertRunId, type RunManifest } from "./types.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const runsDirectory = resolve(projectRoot, ".omega/nightcourt/runs");
const journalPath = resolve(projectRoot, ".omega/nightcourt/journal.jsonl");
const usage = [
  "NightCourt — bundled-fixture tribunal with local Ollama",
  "  run [--deterministic]",
  "  resume <run-id> [--deterministic] [--retry-uncertain-steps]",
  "  six-hour start [run-id]",
  "  six-hour resume|status|logs|stop <run-id>",
  "  --help",
  "Reports: .omega/nightcourt/runs/<run-id>/report.{html,md,json}",
  "Scope: only fixtures/nightcourt-sample; no arbitrary repository support."
].join("\n");
const sixHourUsage = "six-hour start [run-id] | resume <run-id> | status <run-id> | logs <run-id> | stop <run-id>";

async function createManifest(runId: string, resume: boolean, executionMode: RunManifest["executionMode"]): Promise<RunManifest> {
  assertRunId(runId);
  const runDirectory = resolve(runsDirectory, runId);
  await mkdir(runDirectory, { recursive: true });
  const manifestPath = resolve(runDirectory, "run.json");
  if (resume) {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as RunManifest;
    if (manifest.protocol !== "nightcourt-run/v1" || manifest.runId !== runId || manifest.executionMode !== executionMode) {
      throw new Error("Run manifest does not match the requested id or execution mode.");
    }
    return manifest;
  }
  const manifest: RunManifest = { protocol: "nightcourt-run/v1", runId, startedAt: new Date().toISOString(), fixture: "nightcourt-sample", executionMode };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  return manifest;
}

async function runSixHourCommand(action: string | undefined, suppliedRunId: string | undefined, extra: readonly string[]): Promise<void> {
  if ((action === "--help" || action === "-h") && extra.length === 0) {
    console.log(`NightCourt six-hour commands: ${sixHourUsage}`);
    return;
  }
  if (!action || extra.length > 0 || !["start", "resume", "status", "logs", "stop"].includes(action)) {
    throw new Error(`Usage: ${sixHourUsage}`);
  }
  if (action !== "start" && !suppliedRunId) throw new Error(`six-hour ${action} requires a run id.`);
  const runId = action === "start" && !suppliedRunId ? `six-hour-${Date.now()}-${randomUUID().slice(0, 8)}` : suppliedRunId;
  if (!runId) throw new Error("A six-hour run id is required.");
  assertRunId(runId);
  const directory = resolve(projectRoot, ".omega/nightcourt/six-hour", runId);
  const statePath = resolve(directory, "state.json");
  if (action === "status") {
    const result = await inspectSixHourRun(runId, statePath, journalPath);
    console.log(JSON.stringify({ runId, status: result.state.status, productiveMs: result.state.productiveMs, cycles: result.state.cycles.length, state: statePath, executionLog: result.executionLogPath, report: result.reportPath, htmlReport: resolve(directory, "morning-report.html"), jsonReport: resolve(directory, "morning-report.json") }, null, 2));
    return;
  }
  if (action === "logs") {
    console.log(await readFile(resolve(directory, "execution.jsonl"), "utf8"));
    return;
  }
  if (action === "stop") {
    console.log(JSON.stringify({ runId, ...await requestSixHourStop(runId, statePath) }, null, 2));
    return;
  }
  if (action !== "start" && action !== "resume") throw new Error("Unsupported six-hour command.");
  const config = readNightCourtModelConfig();
  await validateNightCourtStartup({ projectRoot, config });
  if (action === "start") {
    console.log(JSON.stringify({ event: "six-hour-starting", runId, state: statePath, executionLog: resolve(directory, "execution.jsonl") }));
  }
  const agents = createOmegaRoleRunner(config);
  let stopRequested = false;
  const requestStop = () => {
    stopRequested = true;
    console.error("Stop requested; NightCourt will finish the active tribunal before checkpointing.");
  };
  process.on("SIGINT", requestStop);
  process.on("SIGTERM", requestStop);
  try {
    const result = await runSixHourTribunal({
      runId,
      statePath,
      journalPath,
      runsDirectory,
      executionMode: "live-model",
      agents,
      durationMs: SIX_HOUR_DURATION_MS,
      resume: action === "resume",
      stopRequested: () => stopRequested
    });
    console.log(JSON.stringify({
      runId,
      status: result.state.status,
      productiveMs: result.state.productiveMs,
      tribunals: result.state.cycles.length,
      state: result.statePath,
      executionLog: result.executionLogPath,
      report: result.reportPath,
      htmlReport: resolve(directory, "morning-report.html"),
      jsonReport: resolve(directory, "morning-report.json")
    }, null, 2));
    if (result.state.lastFailure) process.exitCode = 1;
  } finally {
    process.off("SIGINT", requestStop);
    process.off("SIGTERM", requestStop);
  }
}

async function main(): Promise<void> {
  const [command, ...remaining] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h" || command === "help") {
    console.log(usage);
    return;
  }
  if (command === "six-hour") {
    const [action, runId, ...extra] = remaining;
    await runSixHourCommand(action, runId, extra);
    return;
  }
  if (command !== "run" && command !== "resume") {
    throw new Error("Usage: npm run nightcourt -- run [--deterministic] | resume <run-id> [--deterministic] [--retry-uncertain-steps] | six-hour start [run-id] | six-hour resume|status|logs|stop <run-id>");
  }
  if (remaining.includes("--help") || remaining.includes("-h")) {
    console.log(usage);
    return;
  }
  const runIdArg = command === "resume" ? remaining[0] : undefined;
  const flags = command === "resume" ? remaining.slice(1) : remaining;
  const allowedFlags = command === "resume" ? ["--deterministic", "--retry-uncertain-steps"] : ["--deterministic"];
  const unknownFlags = flags.filter((flag) => !allowedFlags.includes(flag));
  if (unknownFlags.length > 0) throw new Error(`Unsupported argument(s): ${unknownFlags.join(", ")}\n${usage}`);
  const deterministic = flags.includes("--deterministic");
  const executionMode = deterministic ? "deterministic-fixture" : "live-model";
  const config = deterministic ? undefined : readNightCourtModelConfig();
  await validateNightCourtStartup({ projectRoot, ...(config ? { config } : {}) });
  const runId = command === "run" ? `nightcourt-${Date.now()}-${randomUUID().slice(0, 8)}` : runIdArg;
  if (!runId) throw new Error("Resume requires the run id printed by the original invocation.");
  const manifest = await createManifest(runId, command === "resume", executionMode);
  const runDirectory = resolve(runsDirectory, runId);
  const agents = deterministic ? new DeterministicFixtureRoleRunner() : createOmegaRoleRunner(config!);
  const receipt = await runNightCourt({
    runId,
    runDirectory,
    journalPath,
    startedAt: manifest.startedAt,
    executionMode,
    agents,
    confirmUncertainStepTakeover: flags.includes("--retry-uncertain-steps")
  });
  if (receipt.status !== "succeeded") process.exitCode = 1;
  console.log(JSON.stringify({
    runId,
    status: receipt.status,
    execution: agents.executionInfo(),
    report: "failureReport" in receipt ? receipt.failureReport.markdownPath : resolve(runDirectory, "report.md"),
    journal: journalPath
  }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
