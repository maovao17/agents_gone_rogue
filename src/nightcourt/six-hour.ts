import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { open, readFile, rename, rm, mkdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { runNightCourt, type RunNightCourtInput } from "./runner.js";
import { writeSixHourMorningReports } from "./report.js";
import type { NightCourtExecutionMode, RoleRunner } from "./types.js";

export const SIX_HOUR_DURATION_MS = 6 * 60 * 60 * 1000;

type TribunalReceipt = Awaited<ReturnType<typeof runNightCourt>>;
type CycleRunner = (input: RunNightCourtInput) => Promise<TribunalReceipt>;

export interface SixHourCycleRecord {
  readonly runId: string;
  readonly status: "succeeded" | "failed";
  readonly startedAt: string;
  readonly completedAt: string;
  readonly elapsedMs: number;
  readonly completedModelCalls: number;
  readonly provider: string;
  readonly model: string;
  readonly verified: boolean;
  readonly recovered?: boolean;
  readonly interruptedStepIds?: readonly string[];
  readonly replayedSuccessfulStepIds?: readonly string[];
  readonly reportPath?: string;
  readonly error?: string;
}

export interface SixHourRunState {
  readonly protocol: "nightcourt-six-hour/v1";
  readonly runId: string;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly productiveMs: number;
  readonly nextCycleNumber: number;
  readonly activeRunId: string | null;
  readonly activeCycleStartedAt: string | null;
  readonly status: "running" | "paused" | "completed";
  readonly lastFailure: string | null;
  readonly cycles: readonly SixHourCycleRecord[];
}

export interface SixHourRunInput {
  readonly runId: string;
  readonly statePath: string;
  readonly journalPath: string;
  readonly runsDirectory: string;
  readonly executionMode: NightCourtExecutionMode;
  readonly agents: RoleRunner;
  readonly resume?: boolean;
  /** Test seam; production CLI always uses SIX_HOUR_DURATION_MS. */
  readonly durationMs?: number;
  readonly runCycle?: CycleRunner;
  readonly stopRequested?: () => boolean;
  readonly now?: () => Date;
  readonly monotonicNow?: () => number;
}

interface RunLock {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
}

async function saveState(path: string, state: SixHourRunState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx");
  try {
    await file.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
}

async function appendEvent(path: string, event: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const file = await open(path, "a");
  try {
    await file.writeFile(`${JSON.stringify(event)}\n`, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
}

async function readState(path: string, runId: string): Promise<SixHourRunState> {
  const value = JSON.parse(await readFile(path, "utf8")) as SixHourRunState;
  if (value.protocol !== "nightcourt-six-hour/v1" || value.runId !== runId || !Array.isArray(value.cycles)) {
    throw new Error("Six-hour state file has an unsupported protocol or run id; refusing to overwrite it.");
  }
  if (!Number.isSafeInteger(value.durationMs) || value.durationMs <= 0 || !Number.isFinite(value.productiveMs)) {
    throw new Error("Six-hour state file has invalid duration/checkpoint values.");
  }
  return value;
}

async function processIsAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

async function acquireLock(path: string): Promise<() => Promise<void>> {
  await mkdir(dirname(path), { recursive: true });
  const token = randomUUID();
  const lock: RunLock = { pid: process.pid, host: hostname(), token };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const file = await open(path, "wx");
      try {
        await file.writeFile(`${JSON.stringify(lock)}\n`, "utf8");
        await file.sync();
      } finally {
        await file.close();
      }
      return async () => {
        try {
          const current = JSON.parse(await readFile(path, "utf8")) as RunLock;
          if (current.token === token) await rm(path, { force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const current = JSON.parse(await readFile(path, "utf8")) as RunLock;
      if (current.host !== hostname() || !Number.isInteger(current.pid) || await processIsAlive(current.pid)) {
        throw new Error(`Six-hour run is locked by live process ${current.pid} on ${current.host}.`);
      }
      const stalePath = `${path}.stale-${randomUUID()}`;
      try {
        await rename(path, stalePath);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw renameError;
      }
      await rm(stalePath, { force: true });
    }
  }
  throw new Error("Could not acquire the six-hour run lock after clearing a stale owner.");
}

function cycleRunId(runId: string, cycleNumber: number): string {
  const suffix = `-cycle-${String(cycleNumber).padStart(4, "0")}`;
  return `${runId.slice(0, 80 - suffix.length)}${suffix}`;
}

function failureFrom(receipt: TribunalReceipt): string {
  const failedStep = receipt.steps.find((step) => step.status === "failed");
  return failedStep?.error ?? `Tribunal epoch ended with status ${receipt.status}.`;
}

async function readEvents(path: string): Promise<{ events: Record<string, unknown>[]; issues: string[] }> {
  try {
    const contents = await readFile(path, "utf8");
    const events: Record<string, unknown>[] = [];
    const issues: string[] = [];
    const lines = contents.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (!line.trim()) continue;
      try {
        const value = JSON.parse(line) as unknown;
        if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("event is not a JSON object");
        events.push(value as Record<string, unknown>);
      } catch (error) {
        issues.push(`line ${index + 1} is malformed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { events, issues };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [], issues: ["execution log is missing"] };
    throw error;
  }
}

async function writeMorningReport(directory: string, state: SixHourRunState, logPath: string, statePath: string, journalPath: string, statusOverride?: "interrupted"): Promise<string> {
  const { events, issues } = await readEvents(logPath);
  const report = await writeSixHourMorningReports(directory, {
    state, events, statePath, executionLogPath: logPath, journalPath,
    ...(statusOverride ? { statusOverride } : {}), logIssues: issues
  });
  return report.markdownPath;
}

async function lockIsLive(path: string): Promise<boolean> {
  try {
    const lock = JSON.parse(await readFile(path, "utf8")) as RunLock;
    if (lock.host !== hostname() || !Number.isInteger(lock.pid)) return false;
    return processIsAlive(lock.pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return false;
  }
}

export async function requestSixHourStop(runId: string, statePath: string): Promise<{ readonly requested: boolean; readonly pid: number | null; readonly status: SixHourRunState["status"] }> {
  const state = await readState(statePath, runId);
  if (state.status === "completed") return { requested: false, pid: null, status: state.status };
  const lock = JSON.parse(await readFile(`${statePath}.lock`, "utf8")) as RunLock;
  if (lock.host !== hostname() || !Number.isInteger(lock.pid) || !(await processIsAlive(lock.pid))) {
    throw new Error("No live local six-hour driver owns this checkpoint; use status, then resume if needed.");
  }
  process.kill(lock.pid, "SIGTERM");
  return { requested: true, pid: lock.pid, status: state.status };
}

export async function inspectSixHourRun(runId: string, statePath: string, journalPath: string): Promise<{
  readonly state: SixHourRunState;
  readonly reportPath: string;
  readonly executionLogPath: string;
}> {
  const state = await readState(statePath, runId);
  const directory = dirname(statePath);
  const executionLogPath = join(directory, "execution.jsonl");
  const interrupted = state.status === "running" && !(await lockIsLive(`${statePath}.lock`));
  const report = await writeMorningReport(directory, state, executionLogPath, statePath, journalPath, interrupted ? "interrupted" : undefined);
  return { state, reportPath: report, executionLogPath };
}


export async function runSixHourTribunal(input: SixHourRunInput): Promise<{
  readonly state: SixHourRunState;
  readonly statePath: string;
  readonly executionLogPath: string;
  readonly reportPath: string;
}> {
  const now = input.now ?? (() => new Date());
  const monotonicNow = input.monotonicNow ?? (() => performance.now());
  const runCycle = input.runCycle ?? runNightCourt;
  const durationMs = input.durationMs ?? SIX_HOUR_DURATION_MS;
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error("Six-hour duration must be a positive safe integer.");
  const configuredExecution = input.agents.executionInfo();
  if (input.executionMode !== "live-model" || configuredExecution.mode !== "live-model" || configuredExecution.provider !== "ollama-local") {
    throw new Error("Autonomous six-hour tribunals require the loopback Ollama role runner; deterministic, mock, and other providers are not accepted.");
  }
  const directory = dirname(input.statePath);
  const executionLogPath = join(directory, "execution.jsonl");
  const reportPath = join(directory, "morning-report.md");
  const releaseLock = await acquireLock(`${input.statePath}.lock`);
  try {
    let state: SixHourRunState;
    if (input.resume) {
      state = await readState(input.statePath, input.runId);
      if (input.durationMs !== undefined && input.durationMs !== state.durationMs) {
        throw new Error("Resume duration differs from the persisted six-hour target.");
      }
      if (state.status === "completed") {
        return { state, statePath: input.statePath, executionLogPath, reportPath: await writeMorningReport(directory, state, executionLogPath, input.statePath, input.journalPath) };
      }
      await appendEvent(executionLogPath, { at: now().toISOString(), event: "resumed", runId: input.runId, activeRunId: state.activeRunId, productiveMs: state.productiveMs });
      if (state.activeRunId) {
        await appendEvent(executionLogPath, { at: now().toISOString(), event: "interruption-recovery-detected", runId: input.runId, cycleRunId: state.activeRunId, checkpointStatus: state.status });
      }
    } else {
      try {
        await readFile(input.statePath, "utf8");
        throw new Error(`Six-hour run ${input.runId} already has state; use resume rather than starting over.`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      state = {
        protocol: "nightcourt-six-hour/v1", runId: input.runId, durationMs,
        startedAt: now().toISOString(), productiveMs: 0, nextCycleNumber: 1,
        activeRunId: null, activeCycleStartedAt: null, status: "running", lastFailure: null, cycles: []
      };
      await saveState(input.statePath, state);
      await appendEvent(executionLogPath, { at: state.startedAt, event: "started", runId: input.runId, durationMs });
    }

    while (state.productiveMs < state.durationMs) {
      if (input.stopRequested?.()) {
        state = { ...state, status: "paused", activeCycleStartedAt: null };
        await saveState(input.statePath, state);
        await appendEvent(executionLogPath, { at: now().toISOString(), event: "stop-requested", runId: input.runId, activeRunId: state.activeRunId });
        break;
      }
      const recovering = state.activeRunId !== null;
      const activeRunId = state.activeRunId ?? cycleRunId(input.runId, state.nextCycleNumber);
      const cycleStartedAt = now().toISOString();
      state = { ...state, status: "running", activeRunId, activeCycleStartedAt: cycleStartedAt, lastFailure: null };
      await saveState(input.statePath, state);
      await appendEvent(executionLogPath, { at: cycleStartedAt, event: recovering ? "cycle-recovery-started" : "cycle-started", runId: input.runId, cycleRunId: activeRunId });
      const clockStart = monotonicNow();
      let receipt: TribunalReceipt;
      try {
        receipt = await runCycle({
          runId: activeRunId,
          runDirectory: join(input.runsDirectory, activeRunId),
          journalPath: input.journalPath,
          startedAt: cycleStartedAt,
          executionMode: input.executionMode,
          agents: input.agents,
          confirmUncertainStepTakeover: recovering
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state = { ...state, status: "paused", activeCycleStartedAt: null, lastFailure: message };
        await saveState(input.statePath, state);
        await appendEvent(executionLogPath, { at: now().toISOString(), event: "cycle-interrupted", runId: input.runId, cycleRunId: activeRunId, error: message });
        break;
      }
      const completedAt = now().toISOString();
      const reportStep = receipt.steps.find((step) => step.stepId === "report" && step.status === "succeeded");
      const reportResult = (reportStep?.result as unknown as {
        jsonPath?: string;
        verdict?: { verified?: unknown };
        execution?: { mode?: unknown; provider?: unknown; model?: unknown; completedModelCalls?: unknown };
        recovery?: { interruptedStepIds?: readonly string[]; replayedSuccessfulStepIds?: readonly string[] };
      } | undefined) ?? ("failureReport" in receipt ? {
        jsonPath: receipt.failureReport.jsonPath,
        execution: { mode: input.executionMode, provider: receipt.failureReport.execution.provider, model: receipt.failureReport.execution.model, completedModelCalls: receipt.failureReport.execution.completedModelCalls }
      } : undefined);
      const verified = reportResult?.verdict?.verified === true;
      const execution = reportResult?.execution;
      const elapsedMs = Math.max(0, Math.round(monotonicNow() - clockStart));
      const successful = receipt.status === "succeeded" && verified && execution?.mode === "live-model" && execution.provider === "ollama-local" && execution.completedModelCalls === 4 && elapsedMs > 0;
      if (!successful) {
        const error = receipt.status === "failed" ? failureFrom(receipt) : elapsedMs <= 0
          ? "Cycle completed without measurable positive active work; refusing to count or spin on it."
          : "Cycle had no successful live-Ollama evidence report with four completed role responses and a deterministic verified verdict.";
        const cycle: SixHourCycleRecord = {
          runId: activeRunId, status: "failed", startedAt: cycleStartedAt, completedAt, elapsedMs,
          completedModelCalls: typeof execution?.completedModelCalls === "number" ? execution.completedModelCalls : 0,
          provider: String(execution?.provider ?? "ollama-local"), model: String(execution?.model ?? "gpt-oss:latest"),
          verified,
        ...(recovering ? { recovered: false } : {}),
        ...(reportResult?.recovery && typeof reportResult.recovery === "object" ? {
          interruptedStepIds: (reportResult.recovery as { interruptedStepIds?: readonly string[] }).interruptedStepIds ?? [],
          replayedSuccessfulStepIds: (reportResult.recovery as { replayedSuccessfulStepIds?: readonly string[] }).replayedSuccessfulStepIds ?? []
        } : {}),
        ...(reportResult?.jsonPath ? { reportPath: reportResult.jsonPath } : {}), error
        };
        state = { ...state, status: "paused", productiveMs: state.productiveMs, nextCycleNumber: state.nextCycleNumber + 1, activeRunId: null, activeCycleStartedAt: null, lastFailure: error, cycles: [...state.cycles, cycle] };
        await saveState(input.statePath, state);
        await appendEvent(executionLogPath, { at: completedAt, event: "cycle-failed", ...cycle });
        break;
      }
      const cycle: SixHourCycleRecord = {
        runId: activeRunId, status: "succeeded", startedAt: cycleStartedAt, completedAt, elapsedMs,
        completedModelCalls: Number(execution?.completedModelCalls ?? 0),
        provider: String(execution?.provider ?? "ollama-local"), model: String(execution?.model ?? "gpt-oss:latest"),
        verified,
        ...(recovering ? { recovered: true } : {}),
        ...(reportResult?.recovery && typeof reportResult.recovery === "object" ? {
          interruptedStepIds: (reportResult.recovery as { interruptedStepIds?: readonly string[] }).interruptedStepIds ?? [],
          replayedSuccessfulStepIds: (reportResult.recovery as { replayedSuccessfulStepIds?: readonly string[] }).replayedSuccessfulStepIds ?? []
        } : {}),
        ...(reportResult?.jsonPath ? { reportPath: reportResult.jsonPath } : {})
      };
      state = {
        ...state, productiveMs: state.productiveMs + elapsedMs,
        nextCycleNumber: state.nextCycleNumber + 1, activeRunId: null, activeCycleStartedAt: null,
        lastFailure: null, cycles: [...state.cycles, cycle]
      };
      await saveState(input.statePath, state);
      await appendEvent(executionLogPath, { at: completedAt, event: recovering ? "cycle-recovery-completed" : "cycle-completed", ...cycle, productiveMs: state.productiveMs });
    }
    if (state.status === "running" && state.productiveMs >= state.durationMs) {
      state = { ...state, status: "completed", activeRunId: null, activeCycleStartedAt: null };
      await saveState(input.statePath, state);
      await appendEvent(executionLogPath, { at: now().toISOString(), event: "completed", runId: input.runId, productiveMs: state.productiveMs, durationMs: state.durationMs });
    }
    const finalReportPath = await writeMorningReport(directory, state, executionLogPath, input.statePath, input.journalPath);
    return { state, statePath: input.statePath, executionLogPath, reportPath: finalReportPath };
  } finally {
    await releaseLock();
  }
}
