import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { createOmegaRoleRunner } from "../src/nightcourt/agents.ts";
import { readNightCourtModelConfig } from "../src/nightcourt/config.ts";
import { runNightCourt } from "../src/nightcourt/runner.ts";

function chatResponse(model, content) {
  const response = (delta, finishReason = null) => ({
    id: "chatcmpl-nightcourt-test",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  });
  const chunks = [
    `data: ${JSON.stringify(response({ role: "assistant", content }))}`,
    `data: ${JSON.stringify(response({}, "stop"))}`,
    "data: [DONE]"
  ];
  return new Response(`${chunks.join("\n\n")}\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

function messageText(message) {
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
}

test("Omega executes four role prompts sequentially and passes recorded handoffs through the local provider", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-ollama-handoff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = readNightCourtModelConfig({});
  const requests = [];
  const callOrder = [];
  let active = 0;
  let maxActive = 0;
  const responses = {
    planner: "Plan: run only the bundled fixture and verify all actual test receipts.",
    investigator: "The original tests passed on both baseline and mutant, so they did not detect the age-boundary mutation; age 18 is uncovered.",
    repairer: '{"age":18,"expected":true,"rationale":"The inclusive boundary is not covered."}',
    verifier: "The supplied exits and source hash support the deterministic verdict."
  };
  const mockFetch = async (url, init) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      const body = JSON.parse(init.body);
      const system = body.messages.filter((message) => message.role === "system").map(messageText).join("\n");
      const user = body.messages.filter((message) => message.role === "user").map(messageText).join("\n");
      const role = Object.keys(responses).find((name) => system.includes({
        planner: "Plan one fixture-only",
        investigator: "Analyze only the supplied baseline",
        repairer: "Propose one boundary regression input",
        verifier: "Independently assess the supplied recorded receipts"
      }[name]));
      assert.ok(role, "Omega must send a role-specific system prompt");
      assert.equal(String(url), "http://127.0.0.1:11434/v1/chat/completions");
      assert.equal(body.model, "gpt-oss:latest");
      if (role === "investigator") assert.match(user, /"exitCode":0/);
      if (role === "repairer") assert.match(user, /did not detect the age-boundary mutation/);
      if (role === "verifier") assert.match(user, /"sourceRestored":true/);
      requests.push({ role, body, user });
      callOrder.push(role);
      return chatResponse(body.model, responses[role]);
    } finally {
      active -= 1;
    }
  };
  const agents = createOmegaRoleRunner(config, mockFetch);
  const runId = "ollama-handoff-test";
  const receipt = await runNightCourt({
    runId,
    runDirectory: join(directory, "runs", runId),
    journalPath: join(directory, "journal.jsonl"),
    startedAt: new Date(0).toISOString(),
    executionMode: "mock-provider-test",
    agents
  });
  assert.equal(receipt.status, "succeeded", JSON.stringify(receipt.steps.map((step) => ({ stepId: step.stepId, status: step.status, error: step.error }))));
  assert.deepEqual(callOrder, ["planner", "investigator", "repairer", "verifier"]);
  assert.equal(maxActive, 1, "role calls must remain sequential");
  assert.equal(agents.executionInfo().completedModelCalls, 4);
  assert.match(requests[2].user, /age-boundary mutation/);
  assert.match(requests[3].user, /"killed":true/);
  const report = JSON.parse(await readFile(receipt.steps.find((step) => step.stepId === "report").result.jsonPath, "utf8"));
  assert.equal(report.execution.mode, "mock-provider-test");
  assert.equal(report.execution.completedModelCalls, 4);
  assert.ok(report.measuredElapsedMs >= 0);
  assert.match(report.runtimeScope, /Monotonic duration/);
  assert.match(report.chroniclerSummary, /Mock provider responses were used by this test; no live Ollama model calls occurred/);
});

test("malformed Repairer response produces a failed, unresolved report without calling Verifier", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-malformed-repair-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = readNightCourtModelConfig({});
  const calls = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const system = body.messages.filter((message) => message.role === "system").map(messageText).join("\\n");
    const role = system.includes("Plan one fixture-only") ? "planner"
      : system.includes("Analyze only the supplied baseline") ? "investigator"
      : system.includes("Propose one boundary regression input") ? "repairer" : "unexpected";
    calls.push(role);
    const answer = role === "planner" ? "Use the bundled fixture."
      : role === "investigator" ? "The original suite misses the age-18 boundary."
      : "This is not JSON.";
    return chatResponse(body.model, answer);
  };
  const agents = createOmegaRoleRunner(config, mockFetch);
  const runId = "malformed-repair-test";
  const receipt = await runNightCourt({
    runId, runDirectory: join(directory, "runs", runId), journalPath: join(directory, "journal.jsonl"),
    startedAt: new Date(0).toISOString(), executionMode: "mock-provider-test", agents
  });
  assert.equal(receipt.status, "failed");
  assert.deepEqual(calls, ["planner", "investigator", "repairer"]);
  assert.equal(agents.executionInfo().completedModelCalls, 3, "the model response arrived, although the Repairer activity rejected its content");
  const report = JSON.parse(await readFile(receipt.failureReport.jsonPath, "utf8"));
  assert.equal(report.failedStep, "repair");
  assert.equal(report.status, "failed");
  assert.ok(report.endedAt, "failure time should come from the failed journal receipt");
  assert.match(report.clockSemantics.wallClock, /host wall-clock.*UTC ISO 8601/);
  assert.match(report.clockSemantics.duration, /monotonic performance\.now\(\)/);
  assert.match(await readFile(receipt.failureReport.markdownPath, "utf8"), /Wall-clock failed-at time \(UTC\)/);
  assert.equal(report.scorecard.completedModelCalls, 3);
  assert.equal(report.scorecard.modelCallsByRole.Repairer, null, "per-role attribution is unavailable when failure occurred before a result was journaled");
  assert.equal(report.scorecard.testInvocations, 2, "baseline and original-suite mutant receipts are both included");
  assert.ok(report.scorecard.testCasesExecuted > 0);
  assert.equal(report.agents.find((agent) => agent.role === "Repairer").status, "failed");
  assert.match(report.verdictPhrase, /unresolved/i);
  assert.equal(report.verdict, undefined);
});

test("provider transport errors propagate and are not counted as completed model calls", async () => {
  const config = readNightCourtModelConfig({});
  const agents = createOmegaRoleRunner(config, async () => new Response(JSON.stringify({ error: { message: "fixture Ollama failure" } }), {
    status: 400,
    headers: { "content-type": "application/json" }
  }));
  await assert.rejects(agents.run("planner", "test provider failure", "provider-failure-test"), /400|fixture Ollama failure/);
  assert.equal(agents.executionInfo().completedModelCalls, 0);
});

test("role failure is recorded and produces an unresolved partial-evidence handover", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-role-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const agents = {
    executionInfo: () => ({ mode: "deterministic-fixture", provider: "test-failure", model: "none", completedModelCalls: 0 }),
    async run(role) {
      if (role === "planner") throw new Error("planned test failure");
      return "unexpected role call";
    }
  };
  const runId = "role-failure-test";
  const runDirectory = join(directory, "runs", runId);
  const journalPath = join(directory, "journal.jsonl");
  const receipt = await runNightCourt({
    runId, runDirectory, journalPath, startedAt: new Date(0).toISOString(),
    executionMode: "deterministic-fixture", agents
  });
  assert.equal(receipt.status, "failed");
  assert.ok(receipt.failureReport?.jsonPath, "failed run should write a partial-evidence report");
  const failureReport = JSON.parse(await readFile(receipt.failureReport.jsonPath, "utf8"));
  assert.equal(failureReport.status, "failed");
  assert.equal(failureReport.failedStep, "planner");
  assert.equal(failureReport.verdictPhrase.includes("unresolved"), true);
  assert.equal(failureReport.scorecard.completedModelCalls, 0);
  assert.match(await readFile(receipt.failureReport.markdownPath, "utf8"), /No verified verdict was produced|unresolved/i);
  const failureHtml = await readFile(receipt.failureReport.htmlPath, "utf8");
  assert.match(failureHtml, /FAILED/);
  assert.match(failureHtml, /planned test failure/);
  assert.match(failureHtml, /Host wall-clock start \(UTC\)/);
  assert.match(failureHtml, /Failed/);
  assert.match(failureHtml, /monotonic/);
  const journal = new FileOmegaDurableTaskJournalStore(journalPath, { maxTerminalRecords: Infinity });
  const records = await journal.list({ taskId: `nightcourt-${runId}`, epochId: runId, stepId: "planner" });
  assert.ok(records.some((record) => record.status === "failed" && record.error.includes("planned test failure")));
});
