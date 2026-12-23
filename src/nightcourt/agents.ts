import {
  ChatCompletionsCompatibleProvider,
  OmegaRuntime,
  ProviderRegistry,
  SkillRegistry,
  ToolRegistry,
  type AgentSpec
} from "@future-agi/omega-core";
import baseAgentJson from "../../omega.agent.json" with { type: "json" };
import { DeterministicFixtureRoleRunner } from "./deterministic-agents.js";
import type { NightCourtExecutionMode, NightCourtModelConfig, NightCourtRole, RoleExecutionInfo, RoleRunner } from "./types.js";

const providerId = "nightcourt-ollama-local";
const roleNames: Record<NightCourtRole, string> = {
  planner: "Mission Planner",
  investigator: "Coverage Investigator",
  repairer: "Regression Test Repairer",
  verifier: "Independent Verifier",
  chronicler: "Evidence Chronicler"
};
const roleInstructions: Record<NightCourtRole, string> = {
  planner: "Plan one fixture-only NightCourt run. Never claim to have executed a command or modified a file; the controller does that and records receipts. Give a concise sequence and safety boundary.",
  investigator: "Analyze only the supplied baseline and mutant test receipts. State whether the existing tests detect the mutant, identify the precise missed boundary, and cite the supplied evidence. Do not invent commands or results.",
  repairer: "Propose one boundary regression input as exactly one JSON object: {\"age\":18,\"expected\":true,\"rationale\":\"...\"}. Do not return code, markdown, commands, or other fields. The controller validates the values and writes a fixed test template.",
  verifier: "Independently assess the supplied recorded receipts. Do not trust an agent claim over command exit codes or source hashes. State any discrepancy; the deterministic controller verdict is authoritative. Never claim execution not shown in the evidence.",
  chronicler: "Write a concise morning-report summary using only the supplied journal and command receipts. Distinguish deterministic fixture roles from live AI roles. Include failures or caveats and never imply a live model or long-running session occurred unless the evidence says so."
};

export function createOmegaRoleRunner(config: NightCourtModelConfig, fetchImpl?: typeof fetch): RoleRunner {
  const provider = new ChatCompletionsCompatibleProvider({
    id: providerId,
    model: config.model,
    baseUrl: config.baseUrl,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    timeoutMs: 300_000,
    totalTimeoutMs: 300_000,
    streamOptions: null,
    ...(fetchImpl ? { fetch: fetchImpl } : {})
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry(),
    skills: new SkillRegistry()
  });
  const baseAgent = baseAgentJson as AgentSpec;
  const { handoffPolicies: _handoffPolicies, memory: _memory, ...baseAgentForRole } = baseAgent;
  const chronicler = new DeterministicFixtureRoleRunner();
  const executionMode: NightCourtExecutionMode = fetchImpl ? "mock-provider-test" : "live-model";
  let completedModelCalls = 0;

  return {
    executionInfo(): RoleExecutionInfo {
      return {
        mode: executionMode,
        provider: fetchImpl ? "mock-chat-completions" : "ollama-local",
        model: config.model,
        completedModelCalls
      };
    },
    async run(role, input, runId) {
      if (role === "chronicler") return chronicler.run(role, input, runId);
      const agent: AgentSpec = {
        ...baseAgentForRole,
        id: `nightcourt-${role}`,
        name: `NightCourt ${roleNames[role]}`,
        description: `NightCourt ${roleNames[role]} for one isolated fixture run.`,
        instructions: roleInstructions[role],
        model: providerId,
        tools: [],
        skills: [],
        handoffs: [],
        temperature: 0.1,
        outputTruncation: 4000
      };
      const output = await runtime.run(agent, {
        input,
        sessionId: `nightcourt-${runId}-${role}`,
        userId: "nightcourt-local",
        workspaceId: `nightcourt-${runId}`
      });
      completedModelCalls += 1;
      const content = typeof output.content === "string"
        ? output.content
        : output.content.map((part) => {
            const text = (part as { text?: unknown }).text;
            return typeof text === "string" ? text : JSON.stringify(part);
          }).join("\n");
      if (!content.trim()) throw new Error(`NightCourt ${role} returned an empty response.`);
      return content;
    }
  };
}
