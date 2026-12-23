export type NightCourtRole = "planner" | "investigator" | "repairer" | "verifier" | "chronicler";
export type NightCourtExecutionMode = "deterministic-fixture" | "live-model" | "mock-provider-test";

export interface NightCourtModelConfig {
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
}

export interface RegressionCase {
  readonly age: 18;
  readonly expected: true;
  readonly rationale: string;
}

export interface TestRunReceipt {
  readonly command: readonly string[];
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface MutationReceipt {
  readonly status: "applied" | "already_applied";
  readonly beforeSha256: string;
  readonly afterSha256: string;
  readonly file: "src/policy.js";
}

export interface CleanReceipt {
  readonly restored: boolean;
  readonly sourceSha256: string;
  readonly tests: TestRunReceipt;
}

export interface RoleExecutionInfo {
  readonly mode: NightCourtExecutionMode;
  readonly provider: string;
  readonly model: string;
  readonly completedModelCalls: number;
}

export interface RoleRunner {
  run(role: NightCourtRole, input: string, runId: string): Promise<string>;
  executionInfo(): RoleExecutionInfo;
}

export interface RunManifest {
  readonly protocol: "nightcourt-run/v1";
  readonly runId: string;
  readonly startedAt: string;
  readonly fixture: "nightcourt-sample";
  readonly executionMode: NightCourtExecutionMode;
}

export interface NightCourtVerdict {
  readonly verified: boolean;
  readonly baselinePassed: boolean;
  readonly originalTestsMissedMutant: boolean;
  readonly regressionKilledMutant: boolean;
  readonly cleanImprovedSuitePassed: boolean;
  readonly sourceRestored: boolean;
  readonly verifierNote: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRegressionCase(content: string): RegressionCase {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error("Repairer output must be one JSON object; no code or markdown is accepted.");
  }
  if (!isRecord(value) || value.age !== 18 || value.expected !== true || typeof value.rationale !== "string") {
    throw new Error("Repairer must return a boundary case with age=18, expected=true, and a rationale string.");
  }
  if (Object.keys(value).some((key) => !["age", "expected", "rationale"].includes(key))) {
    throw new Error("Repairer output contains unsupported fields.");
  }
  return { age: 18, expected: true, rationale: value.rationale };
}

export function assertRunId(runId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(runId)) {
    throw new Error("Run id must be 1-80 letters, numbers, underscores, or hyphens and start with a letter or number.");
  }
}
