import { mkdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import {
  FileOmegaDurableTaskJournalStore,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskStepDefinition
} from "@future-agi/omega-core";
import { runFixtureTests, requirePass } from "./test-process.js";
import { writeEvidenceReport, writeFailureEvidenceReport } from "./report.js";
import { addBoundaryRegression, applyKnownMutation, fixtureSourceHash, prepareWorkspace, restoreKnownMutation, workspacePath } from "./workspace.js";
import { parseRegressionCase, type CleanReceipt, type NightCourtExecutionMode, type NightCourtVerdict, type RoleExecutionInfo, type RoleRunner, type TestRunReceipt } from "./types.js";

type StepContext = Parameters<NonNullable<OmegaDurableTaskStepDefinition["handler"]>>[0];

function prior<T>(results: Readonly<Record<string, JsonValue>>, stepId: string): T {
  const value = results[stepId];
  if (value === undefined) throw new Error(`Durable step is missing its prerequisite: ${stepId}`);
  return value as T;
}

function activity(stepId: string, input: JsonValue, handler: (context: StepContext) => Promise<unknown>): OmegaDurableTaskStepDefinition {
  return {
    stepId,
    stepKind: "activity",
    input,
    handler: async (context) => {
      const value = await handler(context);
      return { result: JSON.parse(JSON.stringify(value)) as JsonValue };
    }
  };
}

export interface RunNightCourtInput {
  readonly runId: string;
  readonly runDirectory: string;
  readonly journalPath: string;
  readonly startedAt: string;
  readonly executionMode: NightCourtExecutionMode;
  readonly agents: RoleRunner;
  readonly confirmUncertainStepTakeover?: boolean;
}

export async function runNightCourt(input: RunNightCourtInput) {
  const invocationStartedAt = performance.now();
  const { runId, runDirectory, journalPath, startedAt, executionMode, agents } = input;
  const initialExecutionInfo = agents.executionInfo();
  if (initialExecutionInfo.mode !== executionMode) throw new Error("Execution mode does not match the configured role runner.");
  await mkdir(runDirectory, { recursive: true });
  const workspace = workspacePath(runDirectory);
  const taskId = `nightcourt-${runId}`;
  const epochId = runId;
  const journal = new FileOmegaDurableTaskJournalStore(journalPath, { maxTerminalRecords: Infinity });
  const recovery = {
    resumed: false,
    interruptedStepIds: [] as string[],
    replayedSuccessfulStepIds: [] as string[],
    takeoverConfirmed: false,
    interruptedStepStartedAt: null as string | null,
    recoveryObservedAt: null as string | null
  };
  const plannerPrompt = `Plan one sample-fixture tribunal run ${runId}. Allowed operation: inspect the bundled policy fixture, apply the one allowlisted mutation, and write only a fixed age-18 test case. Do not claim execution.`;
  const steps: OmegaDurableTaskStepDefinition[] = [
    activity("prepare-workspace", { runId, fixture: "nightcourt-sample" }, async () => ({ workspace: await prepareWorkspace(runDirectory, runId) })),
    activity("planner", { role: "planner", runId, prompt: plannerPrompt }, async () => ({ content: await agents.run("planner", plannerPrompt, runId) })),
    activity("baseline", { workspace, testFiles: ["test/policy.test.js"], purpose: "record unmutated baseline child-process test evidence" }, async () => {
      const receipt = await runFixtureTests(workspace, false);
      requirePass(receipt, "Baseline fixture tests");
      return receipt;
    }),
    activity("mutant", { workspace, mutation: "allowlisted src/policy.js age >= 18 to age > 18", testFiles: ["test/policy.test.js"] }, async () => {
      const mutation = await applyKnownMutation(workspace);
      const tests = await runFixtureTests(workspace, false);
      requirePass(tests, "Original suite on mutant");
      return { mutation, tests };
    }),
    activity("investigator", { role: "investigator", sources: ["baseline", "mutant"], question: "Did the original tests detect the mutant? Identify the exact missed boundary from the receipts." }, async (context) => {
      const baseline = prior<TestRunReceipt>(context.priorResults, "baseline");
      const mutant = prior<{ mutation: unknown; tests: TestRunReceipt }>(context.priorResults, "mutant");
      const modelInput = JSON.stringify({ baseline, mutant, question: "Did the original tests detect the mutant? Identify the exact missed boundary from the receipts." });
      const content = await agents.run("investigator", modelInput, runId);
      return { modelInput, content };
    }),
    activity("repair", { role: "repairer", source: "investigator", acceptedCase: { age: 18, expected: true }, outputFormat: "one JSON object, no code or markdown" }, async (context) => {
      const investigation = prior<{ content: string }>(context.priorResults, "investigator");
      const modelInput = JSON.stringify({ finding: investigation.content, requirement: "Return exactly one JSON boundary case for age 18. No source code." });
      const content = await agents.run("repairer", modelInput, runId);
      const regressionCase = parseRegressionCase(content);
      const file = await addBoundaryRegression(workspace, regressionCase);
      return { modelInput, content, regressionCase, file };
    }),
    activity("mutant-with-regression", { workspace, testFiles: ["test/policy.test.js", "test/policy.regression.test.js"], expectedEvidence: "age-18 regression fails on mutant" }, async () => {
      const receipt = await runFixtureTests(workspace, true);
      const output = `${receipt.stdout}\n${receipt.stderr}`;
      const killed = receipt.exitCode !== 0 && !receipt.timedOut && output.includes("NightCourt regression: age 18 is an adult");
      if (!killed) throw new Error("Improved test suite did not produce the expected age-18 mutant failure.");
      return { receipt, killed };
    }),
    activity("restore-clean", { workspace, sourceStep: "mutant", testFiles: ["test/policy.test.js", "test/policy.regression.test.js"], requireOriginalSha256: true }, async (context) => {
      const mutant = prior<{ mutation: { beforeSha256: string } }>(context.priorResults, "mutant");
      const restored = await restoreKnownMutation(workspace);
      if (restored.sourceSha256 !== mutant.mutation.beforeSha256) throw new Error("Restored source hash differs from the pre-mutation hash.");
      const tests = await runFixtureTests(workspace, true);
      requirePass(tests, "Clean implementation with improved suite");
      return { ...restored, tests } satisfies CleanReceipt;
    }),
    activity("verifier", { role: "verifier", sources: ["baseline", "mutant", "mutant-with-regression", "restore-clean"], authority: "recorded child-process receipts and source hashes" }, async (context) => {
      const baseline = prior<TestRunReceipt>(context.priorResults, "baseline");
      const mutant = prior<{ mutation: { beforeSha256: string }; tests: TestRunReceipt }>(context.priorResults, "mutant");
      const mutantWithRegression = prior<{ receipt: TestRunReceipt; killed: boolean }>(context.priorResults, "mutant-with-regression");
      const clean = prior<CleanReceipt>(context.priorResults, "restore-clean");
      const sourceRestored = clean.sourceSha256 === mutant.mutation.beforeSha256;
      const verified = baseline.exitCode === 0 && mutant.tests.exitCode === 0 && mutantWithRegression.killed && clean.tests.exitCode === 0 && sourceRestored;
      const modelInput = JSON.stringify({ baseline, mutant, mutantWithRegression, clean, sourceRestored, deterministicVerified: verified });
      const note = await agents.run("verifier", modelInput, runId);
      return {
        modelInput,
        verified,
        baselinePassed: baseline.exitCode === 0,
        originalTestsMissedMutant: mutant.tests.exitCode === 0,
        regressionKilledMutant: mutantWithRegression.killed,
        cleanImprovedSuitePassed: clean.tests.exitCode === 0,
        sourceRestored,
        verifierNote: note
      } satisfies NightCourtVerdict & { modelInput: string };
    }),
    activity("report", { role: "chronicler", sources: ["planner", "baseline", "mutant", "investigator", "repair", "mutant-with-regression", "restore-clean", "verifier"], output: "evidence-backed Morning Report" }, async (context) => {
      const planner = prior<{ content: string }>(context.priorResults, "planner").content;
      const baseline = prior<TestRunReceipt>(context.priorResults, "baseline");
      const mutant = prior<{ mutation: unknown; tests: TestRunReceipt }>(context.priorResults, "mutant");
      const investigatorResult = prior<{ modelInput: string; content: string }>(context.priorResults, "investigator");
      const investigator = investigatorResult.content;
      const repair = prior<{ modelInput: string; content: string }>(context.priorResults, "repair");
      const mutantWithRegression = prior<{ receipt: TestRunReceipt }>(context.priorResults, "mutant-with-regression");
      const clean = prior<CleanReceipt>(context.priorResults, "restore-clean");
      const verifierResult = prior<NightCourtVerdict & { modelInput: string }>(context.priorResults, "verifier");
      const { modelInput: verifierInput, ...verdict } = verifierResult;
      const latestExecution = agents.executionInfo();
      const roleSteps = ["planner", "investigator", "repair", "verifier"];
      const execution: RoleExecutionInfo = {
        ...latestExecution,
        completedModelCalls: executionMode === "deterministic-fixture"
          ? 0
          : roleSteps.filter((stepId) => context.priorResults[stepId] !== undefined).length
      };
      const chroniclerInput = JSON.stringify({
        runId, executionMode, execution, baseline, mutant, investigator, repair,
        mutantWithRegression: mutantWithRegression.receipt, clean, verdict
      });
      const chroniclerSummary = await agents.run("chronicler", chroniclerInput, runId);
      const journalRecords = await journal.list({ taskId, epochId });
      const reportFiles = await writeEvidenceReport(runDirectory, {
        runId, executionMode, execution, startedAt, generatedAt: new Date().toISOString(),
        measuredElapsedMs: Math.max(0, Math.round(performance.now() - invocationStartedAt)),
        runtimeScope: recovery.resumed
          ? "Monotonic duration of the resumed process invocation; earlier interrupted process time is unavailable."
          : "Monotonic duration from this process entering runNightCourt through report generation.",
        workspace, planner, baseline, mutant,
        investigator, repair, mutantWithRegression: mutantWithRegression.receipt, clean,
        verifier: verdict.verifierNote, chroniclerSummary, verdict, journalPath, journalRecords, recovery,
        roles: [
          { role: "Planner", stepId: "planner", input: plannerPrompt, output: planner, sourceSteps: [] },
          { role: "Investigator", stepId: "investigator", input: investigatorResult.modelInput, output: investigator, sourceSteps: ["baseline", "mutant"] },
          { role: "Repairer", stepId: "repair", input: repair.modelInput, output: repair.content, sourceSteps: ["investigator"] },
          { role: "Verifier", stepId: "verifier", input: verifierInput, output: verdict.verifierNote, sourceSteps: ["baseline", "mutant", "mutant-with-regression", "restore-clean"] },
          { role: "Chronicler", stepId: "report", input: chroniclerInput, output: chroniclerSummary, sourceSteps: ["planner", "baseline", "mutant", "investigator", "repair", "mutant-with-regression", "restore-clean", "verifier"] }
        ]
      });
      return { ...reportFiles, finalSourceSha256: await fixtureSourceHash(workspace), executionMode, execution, verdict, recovery };
    })
  ];

  const existing = await journal.list({ taskId, epochId });
  recovery.resumed = existing.length > 0;
  recovery.replayedSuccessfulStepIds = existing.filter((record) => record.status === "succeeded").map((record) => record.stepId);
  const failed = existing.filter((record) => record.status === "failed");
  if (failed.length) throw new Error(`Run ${runId} has failed durable steps (${failed.map((record) => record.stepId).join(", ")}); preserve it for review and start a new run.`);
  const started = existing.filter((record) => record.status === "started");
  let takeOverStepIds: readonly string[] | undefined;
  if (started.length) {
    recovery.interruptedStepStartedAt = typeof started[0].createdAt === "string" ? started[0].createdAt : null;
    recovery.recoveryObservedAt = new Date().toISOString();
    const plan = await planOmegaDurableTaskRecovery({ taskId, epochId, journal, expectedStepIds: steps.map((step) => step.stepId), staleAfterMs: 0 });
    if (!input.confirmUncertainStepTakeover) {
      throw new Error(`Interrupted steps require review and may repeat model calls: ${plan.unsafeStartedStepIds.join(", ")}. Resume only after confirming the old driver is stopped, with --retry-uncertain-steps.`);
    }
    recovery.interruptedStepIds = [...plan.unsafeStartedStepIds];
    recovery.takeoverConfirmed = plan.unsafeStartedStepIds.length > 0;
    if (plan.unsafeStartedStepIds.length !== started.length) throw new Error("Omega recovery plan did not identify every interrupted step; refusing takeover.");
    takeOverStepIds = plan.unsafeStartedStepIds;
  }
  const receipt = await runOmegaDurableTaskEpoch({
    taskId, epochId, journal, steps,
    ...(takeOverStepIds ? { takeOverStepIds } : {}),
    claimLeaseMs: 360_000,
    metadata: { runId, fixture: "nightcourt-sample", startedAt }
  });
  if (receipt.status !== "failed") return receipt;
  const journalRecords = await journal.list({ taskId, epochId });
  const execution = agents.executionInfo();
  const failureReport = await writeFailureEvidenceReport(runDirectory, {
    runId, executionMode, execution, startedAt, generatedAt: new Date().toISOString(),
    measuredElapsedMs: Math.max(0, Math.round(performance.now() - invocationStartedAt)), journalPath, journalRecords
  });
  return { ...receipt, failureReport: { ...failureReport, execution } };
}
