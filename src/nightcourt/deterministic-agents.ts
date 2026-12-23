import type { NightCourtRole, RoleRunner, TestRunReceipt } from "./types.js";

function parseInput(input: string): Record<string, unknown> {
  const value: unknown = JSON.parse(input);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Deterministic fixture role received invalid evidence JSON.");
  return value as Record<string, unknown>;
}

function testExit(value: unknown): number | null {
  if (typeof value !== "object" || value === null || !("exitCode" in value)) throw new Error("Expected an actual test-process receipt.");
  return (value as TestRunReceipt).exitCode;
}

/** Explicit fixture rules for the offline tribunal; this class does not emulate or claim AI reasoning. */
export class DeterministicFixtureRoleRunner implements RoleRunner {
  readonly calls: NightCourtRole[] = [];

  executionInfo() {
    return { mode: "deterministic-fixture" as const, provider: "deterministic-role-rules", model: "none", completedModelCalls: 0 };
  }

  async run(role: NightCourtRole, input: string, _runId: string): Promise<string> {
    this.calls.push(role);
    if (role === "planner") return "Run the bundled fixture only: baseline tests, one allowlisted mutant, boundary test, clean verification, then evidence report.";

    if (role === "investigator") {
      const evidence = parseInput(input);
      const baselineExit = testExit(evidence.baseline);
      const mutant = evidence.mutant as { tests?: unknown } | undefined;
      const mutantExit = testExit(mutant?.tests);
      if (baselineExit !== 0) throw new Error("Investigator cannot assess a failing baseline.");
      if (mutantExit !== 0) return `The existing suite already detects the mutant (exit ${String(mutantExit)}); no missed boundary is established.`;
      return `Baseline tests passed (exit 0) and the mutated implementation also passed the original suite (exit 0). The original tests did not detect the age-boundary mutation; age 18 is not covered.`;
    }

    if (role === "repairer") {
      const evidence = parseInput(input);
      if (typeof evidence.finding !== "string" || !evidence.finding.includes("did not detect the age-boundary mutation")) {
        throw new Error("Repairer requires the Investigator's recorded missed-boundary finding.");
      }
      return JSON.stringify({ age: 18, expected: true, rationale: "The mutation changes the inclusive adult threshold at exactly age 18." });
    }

    if (role === "verifier") {
      const evidence = parseInput(input);
      const baselinePassed = testExit(evidence.baseline) === 0;
      const mutant = evidence.mutant as { tests?: unknown } | undefined;
      const originalSuiteMissed = testExit(mutant?.tests) === 0;
      const regression = evidence.mutantWithRegression as { killed?: unknown } | undefined;
      const clean = evidence.clean as { tests?: unknown } | undefined;
      const sourceRestored = evidence.sourceRestored === true;
      const verified = baselinePassed && originalSuiteMissed && regression?.killed === true && testExit(clean?.tests) === 0 && sourceRestored;
      return `Deterministic independent checks: baseline=${baselinePassed}, original suite missed mutant=${originalSuiteMissed}, regression killed mutant=${regression?.killed === true}, clean suite passed=${testExit(clean?.tests) === 0}, source restored=${sourceRestored}; verified=${verified}.`;
    }

    const evidence = parseInput(input);
    const verdict = evidence.verdict as { verified?: unknown; baselinePassed?: unknown; originalTestsMissedMutant?: unknown; regressionKilledMutant?: unknown; cleanImprovedSuitePassed?: unknown } | undefined;
    const execution = evidence.execution as { mode?: unknown; provider?: unknown; model?: unknown; completedModelCalls?: unknown } | undefined;
    if (!verdict || !execution) throw new Error("Chronicler requires the recorded verifier verdict and execution metadata.");
    const modelNote = execution.mode === "live-model"
      ? `${String(execution.completedModelCalls)} completed local model responses from ${String(execution.provider)} (${String(execution.model)}); Chronicler remained deterministic.`
      : execution.mode === "mock-provider-test"
        ? "Mock provider responses were used by this test; no live Ollama model calls occurred."
        : "No live AI provider was used.";
    const title = execution.mode === "deterministic-fixture" ? "Deterministic fixture tribunal" : "Fixture tribunal";
    return `${title}: baseline ${verdict.baselinePassed === true ? "passed" : "failed"}; original tests ${verdict.originalTestsMissedMutant === true ? "missed the mutant" : "detected it"}; regression ${verdict.regressionKilledMutant === true ? "killed the mutant" : "did not kill the mutant"}; clean improved suite ${verdict.cleanImprovedSuitePassed === true ? "passed" : "failed"}; overall ${verdict.verified === true ? "verified" : "not verified"}. ${modelNote}`;
  }
}
