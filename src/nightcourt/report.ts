import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { NightCourtVerdict, RoleExecutionInfo } from "./types.js";

export interface ReportRoleEvidence {
  readonly role: string;
  readonly stepId: string;
  readonly input: string;
  readonly output: string;
  readonly sourceSteps: readonly string[];
}

export interface ReportRecoveryEvidence {
  readonly resumed: boolean;
  readonly interruptedStepIds: readonly string[];
  readonly replayedSuccessfulStepIds: readonly string[];
  readonly takeoverConfirmed: boolean;
  readonly interruptedStepStartedAt: string | null;
  readonly recoveryObservedAt: string | null;
}

export interface EvidenceReportInput {
  readonly runId: string;
  readonly executionMode: string;
  readonly execution: RoleExecutionInfo;
  readonly startedAt: string;
  readonly generatedAt: string;
  readonly measuredElapsedMs: number;
  readonly runtimeScope: string;
  readonly workspace: string;
  readonly planner: string;
  readonly baseline: unknown;
  readonly mutant: unknown;
  readonly investigator: string;
  readonly repair: unknown;
  readonly mutantWithRegression: unknown;
  readonly clean: unknown;
  readonly verifier: string;
  readonly chroniclerSummary: string;
  readonly verdict: NightCourtVerdict;
  readonly journalPath: string;
  readonly journalRecords: readonly unknown[];
  readonly recovery: ReportRecoveryEvidence;
  readonly roles: readonly ReportRoleEvidence[];
}

const responsibilities: Readonly<Record<string, string>> = {
  Planner: "Plans the fixture-only tribunal; it cannot execute tools or claim receipts.",
  Investigator: "Compares baseline and mutant test receipts to identify an uncovered boundary.",
  Repairer: "Returns a constrained regression case; deterministic code validates and writes it.",
  Verifier: "Reviews recorded test exits and source hashes; the controller verdict remains authoritative.",
  Chronicler: "Summarizes persisted evidence deterministically; it is not a model call."
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, fallback = "Unavailable in persisted evidence"): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function html(value: unknown): string {
  return String(value ?? "Unavailable in persisted evidence").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function pretty(value: unknown): string {
  return JSON.stringify(value ?? "Unavailable in persisted evidence", null, 2);
}

function markdownExcerpt(value: string, maximum = 220): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > maximum ? `${compact.slice(0, maximum)}…` : compact;
}

async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  const file = await open(temporary, "w");
  try {
    await file.writeFile(content, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
}

function testCases(receipt: unknown): number | null {
  const output = `${String(record(receipt).stdout ?? "")}\n${String(record(receipt).stderr ?? "")}`;
  const match = output.match(/(?:ℹ\s*tests|tests)\s+(\d+)/);
  return match ? Number(match[1]) : null;
}

function timelineFromJournal(records: readonly unknown[], generatedAt: string, recovery: ReportRecoveryEvidence): Array<Record<string, unknown>> {
  const timeline: Array<Record<string, unknown>> = [];
  for (const value of records) {
    const item = record(value);
    const stepId = text(item.stepId, "unknown step");
    if (typeof item.createdAt === "string") timeline.push({ at: item.createdAt, kind: "step-started", stepId });
    if (typeof item.updatedAt === "string" && item.status !== "started") {
      timeline.push({ at: item.updatedAt, kind: `step-${String(item.status)}`, stepId, error: item.error ?? null });
    }
  }
  if (recovery.interruptedStepIds.length > 0) {
    for (const stepId of recovery.interruptedStepIds) {
      timeline.push({ at: recovery.interruptedStepStartedAt ?? "Unavailable", kind: "interrupted-step-started-at", stepId });
    }
    timeline.push({ at: recovery.recoveryObservedAt ?? "Unavailable", kind: "recovery-takeover-confirmed", stepId: recovery.interruptedStepIds.join(", ") });
  }
  timeline.push({ at: generatedAt, kind: "report-generated", stepId: "report" });
  return timeline.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

function evidenceReport(input: EvidenceReportInput) {
  const baseline = record(input.baseline);
  const mutant = record(input.mutant);
  const mutantTests = record(mutant.tests);
  const regression = record(input.mutantWithRegression);
  const regressionReceipt = record(regression.receipt ?? input.mutantWithRegression);
  const clean = record(input.clean);
  const cleanTests = record(clean.tests);
  const receipts = [input.baseline, mutantTests, regressionReceipt, cleanTests];
  const testCaseCounts = receipts.map(testCases);
  const availableCases = testCaseCounts.filter((count): count is number => count !== null);
  const modelRoles = input.roles.filter((role) => role.role !== "Chronicler");
  const actualModelMode = input.executionMode === "live-model" || input.executionMode === "mock-provider-test";
  const timeline = timelineFromJournal(input.journalRecords, input.generatedAt, input.recovery);
  const humanReview: string[] = [];
  if (!input.verdict.verified) humanReview.push("The deterministic verdict is not verified; inspect failed receipts before any follow-up action.");
  if (!input.verdict.sourceRestored) humanReview.push("The fixture source hash does not match its pre-mutation hash.");
  if (!input.verdict.cleanImprovedSuitePassed) humanReview.push("The clean improved suite did not pass.");
  if (input.recovery.interruptedStepIds.length > 0) humanReview.push(`Review recovery of interrupted durable step(s): ${input.recovery.interruptedStepIds.join(", ")}.`);
  humanReview.push("Review the proposed age-18 regression case before applying an equivalent change to any real repository.");
  const report = {
    protocol: "nightcourt-evidence-report/v2",
    runId: input.runId,
    executionMode: input.executionMode,
    execution: input.execution,
    status: input.verdict.verified ? "verified" : "unverified",
    startedAt: input.startedAt,
    endedAt: input.generatedAt,
    clockSemantics: {
      wallClock: "startedAt, endedAt, and timeline timestamps are host wall-clock instants serialized as UTC ISO 8601; they are not independently attested.",
      duration: "measuredElapsedMs uses the monotonic performance.now() clock and is not calculated from wall-clock timestamps."
    },
    measuredElapsedMs: Number.isFinite(input.measuredElapsedMs) ? Math.max(0, input.measuredElapsedMs) : null,
    runtimeScope: input.runtimeScope,
    executiveSummary: input.verdict.verified
      ? "The bundled fixture passed baseline and clean checks; the original tests missed the allowlisted mutant, and the added boundary test caught it."
      : "The tribunal did not establish a verified outcome; inspect the recorded failures and human-review items.",
    verdictPhrase: input.verdict.verified ? "Tribunal verdict: verified. The bug has been apprehended in the fixture; the defendant was restored to the original source state." : "Tribunal verdict: unresolved. The court recommends human review before proceeding.",
    scorecard: {
      testInvocations: receipts.length,
      testCasesExecuted: availableCases.length === receipts.length ? availableCases.reduce((sum, count) => sum + count, 0) : null,
      testCaseCountStatus: availableCases.length === receipts.length ? "recorded" : "partial evidence",
      regressionTestsAdded: input.repair && record(input.repair).file ? 1 : 0,
      mutantsApplied: ["applied", "already_applied"].includes(String(record(mutant.mutation).status)) ? 1 : 0,
      mutantsKilled: input.verdict.regressionKilledMutant ? 1 : 0,
      sourceRestored: input.verdict.sourceRestored,
      cleanSuitePassed: input.verdict.cleanImprovedSuitePassed,
      completedModelCalls: input.execution.completedModelCalls,
      recoveries: input.recovery.takeoverConfirmed ? 1 : 0,
      modelCallsByRole: Object.fromEntries(input.roles.map((role) => [role.role, actualModelMode && role.role !== "Chronicler" ? 1 : 0]))
    },
    agents: input.roles.map((role) => ({
      role: role.role,
      responsibility: responsibilities[role.role] ?? "No role description is available.",
      status: role.output ? "completed" : "unavailable",
      stepId: role.stepId,
      sourceSteps: role.sourceSteps,
      input: role.input || "Unavailable in persisted evidence",
      output: role.output || "Unavailable in persisted evidence",
      execution: {
        provider: role.role === "Chronicler" || !actualModelMode ? "deterministic controller" : input.execution.provider,
        model: role.role === "Chronicler" || !actualModelMode ? "none" : input.execution.model,
        callStatus: role.role === "Chronicler" ? "deterministic summary" : actualModelMode ? "completed" : "deterministic fixture role"
      }
    })),
    timeline,
    recovery: input.recovery,
    evidence: {
      omegaJournal: input.journalPath,
      journalStepCount: input.journalRecords.length,
      workspace: input.workspace,
      sourceHashes: { beforeMutation: record(record(mutant.mutation)).beforeSha256 ?? null, afterMutation: record(record(mutant.mutation)).afterSha256 ?? null, final: clean.sourceSha256 ?? null },
      receipts: { baseline: input.baseline, mutant: input.mutant, mutantWithRegression: input.mutantWithRegression, clean: input.clean },
      reportFiles: { json: "report.json", markdown: "report.md", html: "report.html" }
    },
    humanReviewItems: humanReview
  };
  return {
    ...report,
    verdict: input.verdict,
    baseline: input.baseline,
    mutant: input.mutant,
    repair: input.repair,
    mutantWithRegression: input.mutantWithRegression,
    clean: input.clean,
    chroniclerSummary: input.chroniclerSummary
  };
}

function markdownReport(report: ReturnType<typeof evidenceReport>): string {
  const score = report.scorecard;
  const lines = [
    "# NightCourt | Morning Handover",
    "",
    "**The court is now in session.**",
    "",
    `- Run: \`${report.runId}\``,
    `- Status: **${String(report.status).toUpperCase()}**`,
    `- Wall-clock start (UTC): ${report.startedAt}`,
    `- Wall-clock end (UTC): ${report.endedAt}`,
    `- Monotonic measured runtime: ${report.measuredElapsedMs === null ? "Unavailable" : `${report.measuredElapsedMs} ms`}`, `- Runtime scope: ${report.runtimeScope}`,
    `- Provider/model: ${report.execution.provider} / ${report.execution.model}`,
    "",
    `> ${report.verdictPhrase}`,
    "",
    "## At a glance",
    `- Test invocations: ${score.testInvocations}; individual cases executed: ${score.testCasesExecuted ?? "unavailable from receipts"}`,
    `- Regression tests added: ${score.regressionTestsAdded}`,
    `- Mutants killed: ${score.mutantsKilled} / ${score.mutantsApplied}`,
    `- Fixture restored: ${score.sourceRestored}; clean suite passed: ${score.cleanSuitePassed}`,
    `- Completed model calls: ${score.completedModelCalls}; by role: ${Object.entries(score.modelCallsByRole).map(([role, calls]) => `${role} ${calls}`).join(", ")}`,
    `- Recovery: ${report.recovery.resumed ? `resumed; replayed ${report.recovery.replayedSuccessfulStepIds.length} successful steps` : "no recovery recorded"}`,
    "",
    "## Executive summary",
    report.executiveSummary,
    "",
    "## Tribunal timeline"
  ];
  if (report.timeline.length === 0) lines.push("- No timeline events are available in the persisted journal.");
  else for (const event of report.timeline) lines.push(`- ${String(event.at)} — ${String(event.kind)}: ${String(event.stepId)}`);
  lines.push("", "## Agent handover", "Model-generated notes are analysis, not execution receipts. The deterministic verdict comes from persisted command exits and source hashes.");
  for (const agent of report.agents) {
    lines.push(
      `### ${agent.role} — ${agent.status}`,
      `- Responsibility: ${agent.responsibility}`,
      `- Journal step: \`${agent.stepId}\`; handoff inputs: ${agent.sourceSteps.length ? agent.sourceSteps.join(", ") : "mission prompt"}`,
      `- Provider/model: ${agent.execution.provider} / ${agent.execution.model}; ${agent.execution.callStatus}`,
      `- Key finding: ${markdownExcerpt(agent.output)}`,
      "- Exact input/output: the matching `agents` entry in `report.json` and the cited Omega journal step.", ""
    );
  }
  lines.push("## Evidence room", `- Omega journal: \`${report.evidence.omegaJournal}\``, `- Journal steps: ${report.evidence.journalStepCount}`, `- Fixture workspace: \`${report.evidence.workspace}\``, `- Source hashes: before \`${report.evidence.sourceHashes.beforeMutation ?? "unavailable"}\`; mutant \`${report.evidence.sourceHashes.afterMutation ?? "unavailable"}\`; final \`${report.evidence.sourceHashes.final ?? "unavailable"}\`.`, "- Test receipts and complete handoffs are in `report.json`; the HTML copy includes expandable evidence.", "", "## Failures and lessons");
  lines.push(report.verdict.verified ? "- No deterministic verification failure was recorded." : "- Deterministic verification did not pass; investigate the failed journal step and receipts.");
  if (report.recovery.interruptedStepIds.length > 0) lines.push(`- Interrupted work: ${report.recovery.interruptedStepIds.join(", ")}; takeover confirmed: ${report.recovery.takeoverConfirmed}.`);
  if (report.humanReviewItems.length > 0) lines.push("", "## Human action required", ...report.humanReviewItems.map((item) => `- ${item}`));
  else lines.push("", "## Human action required", "No immediate human action is identified by the persisted evidence; this does not approve changes outside the bundled fixture.");
  lines.push("", "## Final NightCourt verdict", `> ${report.verdictPhrase}`, "");
  return lines.join("\n");
}

function htmlDocument(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${html(title)}</title>
<style>
:root{color-scheme:dark;--bg:#0b1114;--panel:#121c20;--panel2:#18252a;--ink:#e9eee9;--muted:#a7b5b1;--gold:#d5b76d;--teal:#6ed8c4;--red:#fa8072;--line:#293a3e;--blue:#91b9db;font:16px/1.55 ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 18% 0%,#1a2b2b 0,transparent 35%),var(--bg);color:var(--ink)}a{color:var(--teal);text-decoration:none}a:hover{text-decoration:underline}.shell{max-width:1180px;margin:0 auto;padding:36px 24px 64px}.eyebrow{letter-spacing:.18em;text-transform:uppercase;color:var(--gold);font-size:.75rem;font-weight:700}.hero{border:1px solid var(--line);border-top:3px solid var(--gold);border-radius:14px;background:linear-gradient(135deg,#182428,#0e171a);padding:30px;box-shadow:0 20px 60px #0005}.hero h1{font:600 clamp(2rem,5vw,3.5rem)/1.05 Georgia,"Times New Roman",serif;margin:.35em 0;color:#f2e5c2}.hero p{max-width:75ch;color:var(--muted)}.meta{display:flex;flex-wrap:wrap;gap:10px;margin-top:20px}.pill{border:1px solid var(--line);border-radius:999px;padding:5px 11px;color:var(--muted);font-size:.82rem}.status{color:var(--teal);border-color:#397b70}.status.bad{color:var(--red);border-color:#7f4945}.links{margin-top:18px;display:flex;gap:16px;flex-wrap:wrap;font-size:.9rem}.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:18px 0}.card,.section{border:1px solid var(--line);background:var(--panel);border-radius:12px;padding:18px}.card .label{color:var(--muted);font-size:.78rem;text-transform:uppercase;letter-spacing:.08em}.card .value{font-size:1.65rem;font-weight:700;margin-top:5px}.section{margin-top:16px}.section h2{font:600 1.55rem Georgia,serif;color:#efdfb6;margin:0 0 12px}.section h3{font-size:1rem;color:var(--teal)}.summary{font-size:1.1rem;max-width:80ch}.verdict{border-left:3px solid var(--gold);padding:12px 16px;background:#1b2424;color:#f0e4c7;font:italic 1.05rem Georgia,serif}.timeline{list-style:none;padding:0;margin:0}.timeline li{display:grid;grid-template-columns:190px 1fr;gap:14px;border-bottom:1px solid var(--line);padding:9px 0}.timeline time{color:var(--muted);font-variant-numeric:tabular-nums;font-size:.86rem}.agent{border:1px solid var(--line);border-radius:9px;margin:10px 0;background:var(--panel2)}.agent summary{cursor:pointer;padding:12px 14px;font-weight:650}.agent .inner{padding:0 14px 14px}.refs{color:var(--muted);font-size:.88rem}.code{white-space:pre-wrap;overflow-wrap:anywhere;background:#0b1215;border:1px solid var(--line);border-radius:7px;padding:12px;color:#d8e5df;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:420px;overflow:auto}.table-wrap{overflow:auto}table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{text-align:left;padding:9px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-size:.75rem;text-transform:uppercase;letter-spacing:.06em}.good{color:var(--teal)}.bad{color:var(--red)}.review{border-left:3px solid var(--gold);padding:8px 12px;margin:8px 0;background:#1b2424}footer{margin-top:20px;color:var(--muted);font-size:.82rem}@media(max-width:760px){.grid{grid-template-columns:repeat(2,minmax(0,1fr))}.timeline li{grid-template-columns:1fr;gap:2px}.shell{padding:18px 12px 40px}.hero{padding:22px}}@media(max-width:420px){.grid{grid-template-columns:1fr}}
</style>
</head>
<body><main class="shell">${body}<footer>NightCourt • Evidence before eloquence. No external assets or services are used.</footer></main></body>
</html>`;
}

export async function writeEvidenceReport(runDirectory: string, input: EvidenceReportInput): Promise<{ jsonPath: string; markdownPath: string; htmlPath: string }> {
  const report = evidenceReport(input);
  const jsonPath = join(runDirectory, "report.json");
  const markdownPath = join(runDirectory, "report.md");
  const htmlPath = join(runDirectory, "report.html");
  const score = report.scorecard;
  const statusClass = report.verdict.verified ? "status" : "status bad";
  const agentsHtml = report.agents.map((agent) => `<details class="agent"><summary>${html(agent.role)} — ${html(agent.status)} <span class="refs">· ${html(agent.execution.provider)} / ${html(agent.execution.model)}</span></summary><div class="inner"><p>${html(agent.responsibility)}</p><p class="refs">Journal step <code>${html(agent.stepId)}</code>; sources: ${html(agent.sourceSteps.length ? agent.sourceSteps.join(", ") : "mission prompt")}; ${html(agent.execution.callStatus)}</p><h3>Input</h3><pre class="code">${html(agent.input)}</pre><h3>Output / finding</h3><pre class="code">${html(agent.output)}</pre></div></details>`).join("");
  const timelineHtml = report.timeline.length
    ? `<ol class="timeline">${report.timeline.map((event) => `<li><time>${html(event.at)}</time><span>${html(event.kind)} — ${html(event.stepId)}</span></li>`).join("")}</ol>`
    : "<p>Timeline unavailable: no persisted journal events were supplied.</p>";
  const reviewHtml = report.humanReviewItems.length
    ? report.humanReviewItems.map((item) => `<p class="review">${html(item)}</p>`).join("")
    : "<p class=\"good\">No immediate human action is identified by the persisted evidence. This is not approval for changes outside the bundled fixture.</p>";
  const body = `<header class="hero"><div class="eyebrow">NightCourt · Engineering handover</div><h1>The Morning Docket</h1><p class="summary">${html(report.executiveSummary)}</p><div class="verdict">${html(report.verdictPhrase)}</div><div class="meta"><span class="pill ${statusClass}">${html(report.status)}</span><span class="pill">Run ${html(report.runId)}</span><span class="pill">${html(report.execution.provider)} · ${html(report.execution.model)}</span><span class="pill">Host wall-clock start (UTC) ${html(report.startedAt)}</span><span class="pill">Host wall-clock end (UTC) ${html(report.endedAt)}</span><span class="pill">${report.measuredElapsedMs === null ? "Monotonic elapsed unavailable" : `${report.measuredElapsedMs} ms monotonic`} · ${html(report.runtimeScope)}</span></div><nav class="links"><a href="report.json">Machine-readable JSON</a><a href="report.md">Markdown handover</a><a href="../../journal.jsonl">Omega durable journal</a></nav></header><section class="grid"><article class="card"><div class="label">Test invocations</div><div class="value">${score.testInvocations}</div></article><article class="card"><div class="label">Test cases run</div><div class="value">${score.testCasesExecuted ?? "—"}</div></article><article class="card"><div class="label">Mutant killed</div><div class="value ${report.verdict.regressionKilledMutant ? "good" : "bad"}">${report.verdict.regressionKilledMutant ? "YES" : "NO"}</div></article><article class="card"><div class="label">Model responses</div><div class="value">${score.completedModelCalls}</div></article></section><section class="section"><h2>Run timeline</h2>${timelineHtml}</section><section class="section"><h2>Agent handover</h2><p class="refs">Model-generated analysis is labeled separately from deterministic test evidence. Expand a role for its exact recorded input and output.</p>${agentsHtml}</section><section class="section"><h2>Evidence room</h2><p>Journal: <code>${html(report.evidence.omegaJournal)}</code> · ${report.evidence.journalStepCount} persisted steps</p><p>Fixture: <code>${html(report.evidence.workspace)}</code></p><p>Source hashes — before <code>${html(report.evidence.sourceHashes.beforeMutation)}</code>; mutant <code>${html(report.evidence.sourceHashes.afterMutation)}</code>; final <code>${html(report.evidence.sourceHashes.final)}</code>.</p><p>Baseline passed: <strong>${html(report.verdict.baselinePassed)}</strong> · Original tests missed mutant: <strong>${html(report.verdict.originalTestsMissedMutant)}</strong> · Regression killed mutant: <strong>${html(report.verdict.regressionKilledMutant)}</strong> · Clean suite passed: <strong>${html(report.verdict.cleanImprovedSuitePassed)}</strong> · Source restored: <strong>${html(report.verdict.sourceRestored)}</strong></p><details><summary>Expand raw persisted test receipts</summary><pre class="code">${html(pretty(report.evidence.receipts))}</pre></details><details><summary>Expand durable journal timeline and recovery data</summary><pre class="code">${html(pretty({ timeline: report.timeline, recovery: report.recovery }))}</pre></details></section><section class="section"><h2>Failures, lessons &amp; human action</h2>${report.verdict.verified ? "<p class=\"good\">No deterministic verification failure was recorded.</p>" : "<p class=\"bad\">The deterministic verdict is unresolved. Inspect failed receipts before proceeding.</p>"}${reviewHtml}</section><section class="section"><h2>Final NightCourt verdict</h2><div class="verdict">${html(report.verdictPhrase)}</div></section>`;
  await atomicWrite(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  await atomicWrite(markdownPath, markdownReport(report));
  await atomicWrite(htmlPath, htmlDocument("NightCourt | Morning Docket", body));
  return { jsonPath, markdownPath, htmlPath };
}

export interface SixHourReportSnapshot {
  readonly state: unknown;
  readonly events: readonly unknown[];
  readonly statePath: string;
  readonly executionLogPath: string;
  readonly journalPath: string;
  readonly statusOverride?: "interrupted";
  readonly logIssues?: readonly string[];
}

async function readPersistedCycleReports(cycles: readonly Record<string, unknown>[]): Promise<Array<Record<string, unknown>>> {
  const reports: Array<Record<string, unknown>> = [];
  for (const cycle of cycles) {
    const path = cycle.reportPath;
    if (typeof path !== "string") {
      reports.push({ runId: cycle.runId, unavailable: true });
      continue;
    }
    try {
      const report = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
      reports.push(report);
    } catch (error) {
      reports.push({ runId: cycle.runId, unavailable: true, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return reports;
}

export async function writeSixHourMorningReports(directory: string, snapshot: SixHourReportSnapshot): Promise<{
  readonly jsonPath: string;
  readonly markdownPath: string;
  readonly htmlPath: string;
}> {
  const state = record(snapshot.state);
  const cycles = Array.isArray(state.cycles) ? state.cycles.map(record) : [];
  const persistedReports = await readPersistedCycleReports(cycles);
  const successful = cycles.filter((cycle) => cycle.status === "succeeded");
  const verified = successful.filter((cycle) => cycle.verified === true);
  const failed = cycles.filter((cycle) => cycle.status === "failed");
  const unverified = successful.filter((cycle) => cycle.verified !== true);
  const modelCallCounts = persistedReports.map((item) => record(item.execution).completedModelCalls).filter((value): value is number => typeof value === "number");
  const modelCalls = persistedReports.length > 0 && modelCallCounts.length === persistedReports.length
    ? modelCallCounts.reduce((sum, count) => sum + count, 0)
    : null;
  const eventRecords = snapshot.events.map(record);
  const checkpointLogIssues: string[] = [];
  const reportTimeline = [...eventRecords];
  for (const cycle of cycles) {
    const cycleId = String(cycle.runId ?? "unavailable");
    const hasStart = eventRecords.some((event) => event.cycleRunId === cycleId && ["cycle-started", "cycle-recovery-started"].includes(String(event.event)));
    const hasEnd = eventRecords.some((event) => event.cycleRunId === cycleId && ["cycle-completed", "cycle-recovery-completed", "cycle-failed", "cycle-interrupted"].includes(String(event.event)));
    if (!hasStart) checkpointLogIssues.push(`Checkpoint cycle ${cycleId} has no matching start event.`);
    if (!hasEnd) {
      checkpointLogIssues.push(`Checkpoint cycle ${cycleId} has no matching terminal event; checkpoint timestamps remain available.`);
      if (typeof cycle.completedAt === "string") reportTimeline.push({ at: cycle.completedAt, event: "checkpoint-terminal-event-missing-from-log", cycleRunId: cycleId, evidenceSource: "persisted checkpoint" });
    }
  }
  if (snapshot.statusOverride === "interrupted" && typeof state.activeRunId === "string" && !eventRecords.some((event) => event.cycleRunId === state.activeRunId && ["cycle-started", "cycle-recovery-started"].includes(String(event.event)))) {
    checkpointLogIssues.push(`Active checkpoint cycle ${state.activeRunId} has no matching start event.`);
    if (typeof state.activeCycleStartedAt === "string") reportTimeline.push({ at: state.activeCycleStartedAt, event: "checkpoint-active-cycle-start-missing-from-log", cycleRunId: state.activeRunId, evidenceSource: "persisted checkpoint" });
  }
  const logIntegrityIssues = [...(snapshot.logIssues ?? []), ...checkpointLogIssues];
  const recoveryEvents = eventRecords.filter((event) => ["cycle-recovery-started", "interruption-recovery-detected"].includes(String(event.event)));
  const recoveryCycleIds = new Set(recoveryEvents.map((event) => event.cycleRunId).filter((runId): runId is string => typeof runId === "string"));
  const interruptedIdSet = new Set(eventRecords.filter((event) => ["cycle-interrupted", "interruption-recovery-detected"].includes(String(event.event))).map((event) => String(event.cycleRunId ?? event.runId ?? "unavailable")));
  if (snapshot.statusOverride === "interrupted" && typeof state.activeRunId === "string") interruptedIdSet.add(state.activeRunId);
  const interruptedIds = [...interruptedIdSet];
  const successfulRecoveries = cycles.filter((cycle) => cycle.status === "succeeded" && cycle.recovered === true).length;
  const resumed = eventRecords.some((event) => event.event === "resumed");
  const endEvent = [...eventRecords].reverse().find((event) => ["completed", "stop-requested", "cycle-failed"].includes(String(event.event)));
  const status = snapshot.statusOverride ?? String(state.status ?? "unavailable");
  const durationMs = typeof state.durationMs === "number" ? state.durationMs : null;
  const productiveMs = typeof state.productiveMs === "number" ? state.productiveMs : null;
  const reportCycles = cycles.map((cycle, index) => ({
    ...cycle,
    reportEvidence: persistedReports[index] ?? { unavailable: true }
  }));
  const scorecards = persistedReports.map((report) => record(report.scorecard));
  const scorecardFields = ["testInvocations", "testCasesExecuted", "regressionTestsAdded", "mutantsApplied", "mutantsKilled"] as const;
  const totals = Object.fromEntries(scorecardFields.map((field) => {
    const values = scorecards.map((score) => score[field]).filter((value): value is number => typeof value === "number");
    return [field, scorecards.length > 0 && values.length === scorecards.length ? values.reduce((sum, value) => sum + value, 0) : null];
  }));
  const agentCallsByRole: Record<string, number | null> = {};
  for (const role of ["Planner", "Investigator", "Repairer", "Verifier", "Chronicler"]) {
    const values = persistedReports.map((report) => {
      const recordedCount = record(record(report.scorecard).modelCallsByRole)[role];
      if (typeof recordedCount === "number" || recordedCount === null) return recordedCount;
      const roles = Array.isArray(report.agents) ? report.agents.map(record) : [];
      const item = roles.find((candidate) => candidate.role === role);
      if (!item) return null;
      const callStatus = record(item.execution).callStatus;
      if (callStatus === "completed") return 1;
      if (callStatus === "deterministic summary" || callStatus === "deterministic fixture role" || item.status === "not reached") return 0;
      return null;
    });
    agentCallsByRole[role] = values.length > 0 && values.every((value) => value !== null) ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;
  }
  const humanReviewItems: string[] = [];
  if (status !== "completed") humanReviewItems.push(`The six-hour work target is not complete; current status is ${status}. Resume or inspect the checkpoint before claiming completion.`);
  if (failed.length > 0) humanReviewItems.push(`${failed.length} tribunal attempt(s) failed. Inspect the error and journal before deciding to resume.`);
  if (unverified.length > 0) humanReviewItems.push(`${unverified.length} completed cycle(s) lack a verified deterministic verdict.`);
  if (interruptedIds.length > 0) humanReviewItems.push(`Inspect interrupted cycle(s): ${interruptedIds.join(", ")}; recovery evidence is recorded in the timeline and per-cycle journal.`);
  if (state.activeRunId) humanReviewItems.push(`Cycle ${String(state.activeRunId)} remains active in the checkpoint and requires process/recovery inspection.`);
  if (logIntegrityIssues.length) humanReviewItems.push(...logIntegrityIssues.map((issue) => `Execution log integrity: ${issue}`));
  if (persistedReports.some((report) => report.unavailable === true)) humanReviewItems.push("One or more per-cycle JSON reports are unavailable; their raw journal records remain the authoritative fallback.");
  if (humanReviewItems.length === 0) humanReviewItems.push("No immediate failure or recovery action is indicated by persisted evidence. Review the completed fixture-only handover before applying anything to another repository.");
  const report = {
    protocol: "nightcourt-six-hour-report/v2",
    runId: state.runId ?? "Unavailable in persisted evidence",
    status,
    resumed,
    startedAt: state.startedAt ?? null,
    endedAt: endEvent?.at ?? (state.status === "completed" && typeof cycles[cycles.length - 1]?.completedAt === "string" ? cycles[cycles.length - 1].completedAt : null),
    clockSemantics: {
      wallClock: "startedAt, endedAt, and timeline event timestamps are host wall-clock instants serialized as UTC ISO 8601; they are not independently attested.",
      duration: "measuredRuntimeMs sums completed-cycle elapsedMs values measured by performance.now() (monotonic); it is not calculated from wall-clock timestamps."
    },
    measuredRuntimeMs: productiveMs,
    targetRuntimeMs: durationMs,
    targetMet: status === "completed" && durationMs !== null && productiveMs !== null && productiveMs >= durationMs,
    executiveSummary: status === "completed"
      ? `${verified.length} of ${successful.length} completed tribunals earned a deterministic verified verdict over ${productiveMs ?? "unavailable"} measured active milliseconds.`
      : `The run is ${status}; ${verified.length} verified tribunal(s) and ${failed.length} failed attempt(s) are recorded. The six-hour target is not claimed unless measured completed work reached it.`,
    verdictPhrase: status === "completed" && verified.length === successful.length && failed.length === 0
      ? "Overnight verdict: verified. The fixture’s bug was apprehended, and every counted cycle left the defendant restored. The court recommends human review before any real-repository change."
      : `Overnight verdict: ${status}. Not every suspect was convicted; ${humanReviewItems.length} human-review item(s) remain in the docket.`,
    scorecard: {
      completedCycles: successful.length,
      verifiedSuccessfulCycles: verified.length,
      failedCycles: failed.length,
      interruptedCycles: interruptedIds.length,
      unverifiedCycles: unverified.length,
      completedModelCalls: modelCalls,
      modelCallsByAgent: agentCallsByRole,
      tests: totals,
      sourceRestorationVerifiedCycles: verified.filter((cycle) => record(record(record(cycle.reportEvidence).verdict)).sourceRestored === true).length,
      cleanSuiteVerifiedCycles: verified.filter((cycle) => record(record(record(cycle.reportEvidence).verdict)).cleanImprovedSuitePassed === true).length,
      recoveryAttempts: recoveryCycleIds.size,
      successfulRecoveries,
      recoveries: successfulRecoveries,
      humanReviewItems: humanReviewItems.length
    },
    timeline: reportTimeline,
    agents: persistedReports.map((item, index) => ({ cycleRunId: cycles[index]?.runId ?? "Unavailable", reportPath: cycles[index]?.reportPath ?? null, roles: item.agents ?? "Unavailable in persisted evidence" })),
    cycles: reportCycles,
    evidence: {
      checkpoint: snapshot.statePath,
      omegaJournal: snapshot.journalPath,
      eventLog: snapshot.executionLogPath,
      perCycleReports: cycles.map((cycle) => ({ runId: cycle.runId, report: cycle.reportPath ?? null })),
      rawLogIntegrityIssues: logIntegrityIssues
    },
    failures: failed.map((cycle) => ({ runId: cycle.runId, error: cycle.error ?? "Unavailable in persisted evidence", retryPolicy: "No automatic retry; resume creates a new tribunal cycle." })),
    humanReviewItems
  };
  const start = text(report.startedAt, "Unavailable");
  const end = text(report.endedAt, "Unavailable; run is partial or interrupted");
  const timelineRows = reportTimeline.length
    ? reportTimeline.map((event) => `- ${text(event.at)} — **${text(event.event)}**${event.cycleRunId ? ` (${String(event.cycleRunId)})` : ""}${event.evidenceSource ? ` [${String(event.evidenceSource)}]` : ""}${event.error ? ` — ${String(event.error)}` : ""}`)
    : ["- No execution events are available in the persisted log."];
  const htmlTimeline = reportTimeline.length
    ? `<ol class="timeline">${reportTimeline.map((event) => `<li><time>${html(event.at)}</time><span><strong>${html(event.event)}</strong>${event.cycleRunId ? ` · ${html(event.cycleRunId)}` : ""}${event.evidenceSource ? ` · ${html(event.evidenceSource)}` : ""}${event.error ? `<br><span class="bad">${html(event.error)}</span>` : ""}</span></li>`).join("")}</ol>`
    : "<p>Timeline unavailable: no persisted events.</p>";
  const cycleRows = cycles.map((cycle) => `<tr><td>${html(cycle.runId)}</td><td>${html(cycle.status)}</td><td>${html(cycle.verified)}</td><td>${html(cycle.completedModelCalls)}</td><td>${html(cycle.elapsedMs)} ms</td><td>${cycle.reportPath ? `<a href="${html(pathToFileURL(String(cycle.reportPath)).href)}">Open report</a>` : "Unavailable"}</td></tr>`).join("");
  const markdown = [
    "# NightCourt | Six-Hour Morning Handover", "", "**The court is now in session.**", "",
    `- Run: \`${report.runId}\``, `- Status: **${status}${resumed ? " (resumed)" : ""}**`, `- Wall-clock start (UTC): ${start}`, `- Wall-clock end (UTC): ${end}`,
    `- Actual measured completed-work runtime (monotonic): ${productiveMs === null ? "Unavailable" : `${productiveMs} ms`}`,
    `- Six-hour target met: **${report.targetMet}**`, "", `> ${report.verdictPhrase}`, "",
    "## At a glance", `- Completed / verified cycles: ${successful.length} / ${verified.length}`,
    `- Failed / interrupted / unverified: ${failed.length} / ${interruptedIds.length} / ${unverified.length}`,
    `- Model responses: ${modelCalls ?? "unavailable from persisted per-cycle reports"}; by agent: ${Object.entries(agentCallsByRole).map(([role, value]) => `${role} ${value ?? "unavailable"}`).join(", ")}`,
    `- Test metrics: ${pretty(totals)}`, `- Recovery attempts / successful recoveries: ${recoveryCycleIds.size} / ${successfulRecoveries}`, `- Human-review items: ${humanReviewItems.length}`,
    "", "## Overnight timeline", ...timelineRows, "", "## Agent handover",
    "Per-cycle reports contain exact role inputs/outputs, model status, and deterministic receipts. Calls marked unavailable are not inferred.",
    ...cycles.map((cycle) => `- **${String(cycle.runId)}:** ${String(cycle.status)}; report ${cycle.reportPath ? `\`${cycle.reportPath}\`` : "unavailable"}.`),
    "", "## Evidence room", `- Checkpoint: \`${String(report.evidence.checkpoint)}\``, `- Omega journal: \`${String(report.evidence.omegaJournal)}\``,
    `- Event log: \`${String(report.evidence.eventLog)}\``, "- Each per-cycle report has a JSON, Markdown, and standalone HTML version.",
    "", "## Failures and lessons",
    ...(failed.length ? failed.map((cycle) => `- ${String(cycle.runId)}: ${String(cycle.error ?? "Failure detail unavailable")}`) : ["- No failed tribunal attempts are recorded."]),
    "", "## Human action required", ...humanReviewItems.map((item) => `- ${item}`), "", "## Final NightCourt verdict", `> ${report.verdictPhrase}`, ""
  ].join("\n");
  const statusClass = report.targetMet && verified.length === successful.length && failed.length === 0 ? "status" : "status bad";
  const body = `<header class="hero"><div class="eyebrow">NightCourt · Overnight engineering handover</div><h1>The Six-Hour Docket</h1><p class="summary">${html(report.executiveSummary)}</p><div class="verdict">${html(report.verdictPhrase)}</div><div class="meta"><span class="pill ${statusClass}">${html(status)}${resumed ? " · resumed" : ""}</span><span class="pill">Run ${html(report.runId)}</span><span class="pill">Host wall-clock start (UTC) ${html(start)}</span><span class="pill">Host wall-clock end (UTC) ${html(end)}</span><span class="pill">${productiveMs === null ? "Monotonic measured work unavailable" : `${productiveMs} ms monotonic measured work`}</span></div><nav class="links"><a href="morning-report.json">Machine-readable JSON</a><a href="morning-report.md">Markdown handover</a><a href="execution.jsonl">Event log</a><a href="${html(pathToFileURL(snapshot.journalPath).href)}">Omega journal</a></nav></header><section class="grid"><article class="card"><div class="label">Verified cycles</div><div class="value">${verified.length}</div></article><article class="card"><div class="label">Failed / interrupted</div><div class="value ${failed.length || interruptedIds.length ? "bad" : "good"}">${failed.length} / ${interruptedIds.length}</div></article><article class="card"><div class="label">Local model responses</div><div class="value">${modelCalls ?? "—"}</div></article><article class="card"><div class="label">Recovery attempts / successful</div><div class="value">${recoveryCycleIds.size} / ${successfulRecoveries}</div></article><article class="card"><div class="label">Human review</div><div class="value">${humanReviewItems.length}</div></article></section><section class="section"><h2>Overnight timeline</h2>${htmlTimeline}</section><section class="section"><h2>Cycle docket</h2><div class="table-wrap"><table><thead><tr><th>Cycle</th><th>Outcome</th><th>Verified</th><th>Model responses</th><th>Measured work</th><th>Evidence</th></tr></thead><tbody>${cycleRows || "<tr><td colspan=\"6\">No completed or failed cycle receipts are available.</td></tr>"}</tbody></table></div></section><section class="section"><h2>Evidence room</h2><p>Checkpoint: <code>${html(snapshot.statePath)}</code></p><p>Omega journal: <code>${html(snapshot.journalPath)}</code></p><p>Event log: <code>${html(snapshot.executionLogPath)}</code></p><details><summary>Expand all persisted run events</summary><pre class="code">${html(pretty(eventRecords))}</pre></details><details><summary>Expand per-cycle scorecards and agent references</summary><pre class="code">${html(pretty(report.agents))}</pre></details></section><section class="section"><h2>Failures, lessons &amp; human action</h2>${humanReviewItems.map((item) => `<p class="review">${html(item)}</p>`).join("")}</section><section class="section"><h2>Final NightCourt verdict</h2><div class="verdict">${html(report.verdictPhrase)}</div></section>`;
  const jsonPath = join(directory, "morning-report.json");
  const markdownPath = join(directory, "morning-report.md");
  const htmlPath = join(directory, "morning-report.html");
  await atomicWrite(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  await atomicWrite(markdownPath, markdown);
  await atomicWrite(htmlPath, htmlDocument("NightCourt | Six-Hour Docket", body));
  return { jsonPath, markdownPath, htmlPath };
}

export async function writeFailureEvidenceReport(runDirectory: string, input: {
  readonly runId: string;
  readonly executionMode: string;
  readonly execution: RoleExecutionInfo;
  readonly startedAt: string;
  readonly generatedAt: string;
  readonly measuredElapsedMs: number;
  readonly journalPath: string;
  readonly journalRecords: readonly unknown[];
}): Promise<{ jsonPath: string; markdownPath: string; htmlPath: string }> {
  const byStep = new Map(input.journalRecords.map((value) => {
    const item = record(value);
    return [String(item.stepId), item] as const;
  }));
  const failure = [...input.journalRecords].map(record).find((item) => item.status === "failed");
  const failureMessage = text(failure?.error, "Failure detail unavailable in journal.");
  const rolePlan = [
    { role: "Planner", stepId: "planner", responsibility: responsibilities.Planner },
    { role: "Investigator", stepId: "investigator", responsibility: responsibilities.Investigator },
    { role: "Repairer", stepId: "repair", responsibility: responsibilities.Repairer },
    { role: "Verifier", stepId: "verifier", responsibility: responsibilities.Verifier },
    { role: "Chronicler", stepId: "report", responsibility: responsibilities.Chronicler }
  ];
  const live = input.executionMode === "live-model" || input.executionMode === "mock-provider-test";
  const agents = rolePlan.map((role) => {
    const step = byStep.get(role.stepId);
    const result = record(step?.result);
    const output = text(result.content, text(result.verifierNote, role.role === "Chronicler" ? "Not reached; no evidence summary was generated." : "No completed role output was persisted."));
    const roleInput = text(result.modelInput, text(record(step?.input).prompt, pretty(step?.input)));
    return {
      ...role,
      status: step?.status === "succeeded" ? "completed" : step?.status === "failed" ? "failed" : step?.status === "started" ? "interrupted / uncertain" : "not reached",
      input: roleInput,
      output,
      provider: live && role.role !== "Chronicler" && step?.status === "succeeded" ? input.execution.provider : role.role === "Chronicler" ? "deterministic controller" : "unavailable",
      model: live && role.role !== "Chronicler" && step?.status === "succeeded" ? input.execution.model : "none / unavailable"
    };
  });
  const completedModelCalls = input.execution.completedModelCalls;
  const testReceipts = input.journalRecords.map(record).flatMap((item) => {
    const result = record(item.result);
    const candidates = [result, result.tests, result.receipt, record(result.receipt).tests].map(record);
    return candidates.filter((candidate) => typeof candidate.exitCode === "number" || candidate.exitCode === null);
  });
  const testsAvailable = testReceipts.length;
  const caseCounts = testReceipts.map((receipt) => testCases(receipt)).filter((count): count is number => count !== null);
  const report = {
    protocol: "nightcourt-evidence-report/v2",
    runId: input.runId,
    executionMode: input.executionMode,
    execution: { ...input.execution, completedModelCalls },
    status: "failed",
    startedAt: input.startedAt,
    endedAt: typeof failure?.updatedAt === "string" ? failure.updatedAt : null,
    clockSemantics: {
      wallClock: "startedAt, endedAt, and timeline timestamps are host wall-clock instants serialized as UTC ISO 8601; they are not independently attested.",
      duration: "measuredElapsedMs uses the monotonic performance.now() clock and is not calculated from wall-clock timestamps."
    },
    measuredElapsedMs: Number.isFinite(input.measuredElapsedMs) ? Math.max(0, input.measuredElapsedMs) : null,
    runtimeScope: "Monotonic duration of the process invocation that generated this partial report; earlier interrupted processes are not included.",
    executiveSummary: `Tribunal stopped at ${text(failure?.stepId, "an unknown durable step")}; no verified verdict was produced.`,
    verdictPhrase: "Tribunal verdict: unresolved. The court recommends human review; an unfinished case is not an acquittal.",
    failedStep: failure?.stepId ?? null,
    failure: failureMessage,
    scorecard: {
      completedModelCalls,
      modelCallsByRole: Object.fromEntries(rolePlan.map((role) => {
        if (role.role === "Chronicler") return [role.role, 0];
        const stepStatus = byStep.get(role.stepId)?.status;
        return [role.role, stepStatus === "succeeded" ? 1 : stepStatus === "failed" ? null : 0];
      })),
      testInvocations: testsAvailable,
      testCasesExecuted: caseCounts.length === testsAvailable ? caseCounts.reduce((sum, count) => sum + count, 0) : null,
      sourceRestoration: byStep.get("restore-clean")?.status === "succeeded" ? "verified" : "unavailable / not reached",
      cleanSuite: byStep.get("restore-clean")?.status === "succeeded" ? "passed" : "unavailable / not reached"
    },
    timeline: timelineFromJournal(input.journalRecords, input.generatedAt, { resumed: false, interruptedStepIds: [], replayedSuccessfulStepIds: [], takeoverConfirmed: false, interruptedStepStartedAt: null, recoveryObservedAt: null }),
    agents,
    journal: input.journalPath,
    journalRecords: input.journalRecords,
    humanReviewItems: [
      `Inspect failed durable step ${text(failure?.stepId, "unknown")} and its persisted error: ${failureMessage}`,
      byStep.get("restore-clean")?.status === "succeeded" ? "Source restoration completed before failure." : "The isolated fixture may remain mutated; do not reuse it as a clean workspace without checking its sentinel and source hash.",
      "No final deterministic verdict exists; do not treat model claims as test success."
    ]
  };
  const timeline = report.timeline.map((event) => `- ${String(event.at)} — ${String(event.kind)}: ${String(event.stepId)}`);
  const markdown = [
    "# NightCourt | Morning Docket — Incomplete",
    "",
    "**The court is adjourned pending evidence.**",
    "",
    `- Run: \`${input.runId}\``, `- Status: **FAILED**`, `- Wall-clock start (UTC): ${input.startedAt}`, `- Wall-clock failed-at time (UTC): ${text(report.endedAt, "unavailable in journal")}; this is not a successful run completion.`, `- Monotonic measured runtime: ${report.measuredElapsedMs ?? "unavailable"} ms; ${report.runtimeScope}`,
    `- Model/provider: ${input.execution.model} / ${input.execution.provider}`, "", `> ${report.verdictPhrase}`,
    "", "## Failure", `- Durable step: ${text(failure?.stepId, "unknown")}`, `- Error: ${failureMessage}`,
    "", "## At a glance", `- Completed model calls: ${completedModelCalls}`, `- Test invocations with receipts: ${testsAvailable}`,
    `- Test cases: ${report.scorecard.testCasesExecuted ?? "unavailable / partial evidence"}`,
    `- Fixture restoration: ${report.scorecard.sourceRestoration}`, `- Clean suite: ${report.scorecard.cleanSuite}`,
    "", "## Timeline", ...(timeline.length ? timeline : ["- No journal timestamps are available."]),
    "", "## Agent handover", ...agents.map((agent) => `- **${agent.role}: ${agent.status}** — ${agent.provider} / ${agent.model}; input/output are in the JSON report and Omega journal.`),
    "", "## Evidence room", `- Omega journal: \`${input.journalPath}\``, "- This report contains only journaled partial results; missing evidence is unavailable, not inferred.",
    "", "## Human action required", ...report.humanReviewItems.map((item) => `- ${item}`), "", `> ${report.verdictPhrase}`, ""
  ].join("\n");
  const body = `<header class="hero"><div class="eyebrow">NightCourt · Incomplete case handover</div><h1>The docket is unresolved</h1><p>${html(report.executiveSummary)}</p><div class="verdict">${html(report.verdictPhrase)}</div><div class="meta"><span class="pill status bad">FAILED</span><span class="pill">Run ${html(input.runId)}</span><span class="pill">Host wall-clock start (UTC) ${html(input.startedAt)}</span><span class="pill">Host wall-clock failed-at time (UTC) ${html(report.endedAt ?? "unavailable")}</span><span class="pill">${report.measuredElapsedMs ?? "unavailable"} ms monotonic</span><span class="pill">${html(input.execution.provider)} · ${html(input.execution.model)}</span></div><nav class="links"><a href="report.json">JSON</a><a href="report.md">Markdown</a><a href="../../journal.jsonl">Omega journal</a></nav></header><section class="grid"><article class="card"><div class="label">Failed step</div><div class="value bad">${html(failure?.stepId ?? "unknown")}</div></article><article class="card"><div class="label">Model calls completed</div><div class="value">${completedModelCalls}</div></article><article class="card"><div class="label">Test receipts</div><div class="value">${testsAvailable}</div></article><article class="card"><div class="label">Final verdict</div><div class="value bad">UNRESOLVED</div></article></section><section class="section"><h2>Failure evidence</h2><p class="bad">${html(failureMessage)}</p><details><summary>Expand the persisted journal records</summary><pre class="code">${html(pretty(input.journalRecords))}</pre></details></section><section class="section"><h2>Agent handover</h2>${agents.map((agent) => `<details class="agent"><summary>${html(agent.role)} — ${html(agent.status)}</summary><div class="inner"><p>${html(agent.responsibility)}</p><p class="refs">Step ${html(agent.stepId)} · ${html(agent.provider)} / ${html(agent.model)}</p><h3>Input</h3><pre class="code">${html(agent.input)}</pre><h3>Output</h3><pre class="code">${html(agent.output)}</pre></div></details>`).join("")}</section><section class="section"><h2>Timeline</h2>${timeline.length ? `<ol class="timeline">${report.timeline.map((event) => `<li><time>${html(event.at)}</time><span>${html(event.kind)} · ${html(event.stepId)}</span></li>`).join("")}</ol>` : "<p>Timeline unavailable.</p>"}</section><section class="section"><h2>Human action required</h2>${report.humanReviewItems.map((item) => `<p class="review">${html(item)}</p>`).join("")}</section>`;
  const jsonPath = join(runDirectory, "report.json");
  const markdownPath = join(runDirectory, "report.md");
  const htmlPath = join(runDirectory, "report.html");
  await atomicWrite(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  await atomicWrite(markdownPath, markdown);
  await atomicWrite(htmlPath, htmlDocument("NightCourt | Incomplete Docket", body));
  return { jsonPath, markdownPath, htmlPath };
}
