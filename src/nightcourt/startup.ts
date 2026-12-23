import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { NightCourtModelConfig } from "./types.js";

const requiredFiles = [
  "package.json",
  "fixtures/nightcourt-sample/package.json",
  "fixtures/nightcourt-sample/src/policy.js",
  "fixtures/nightcourt-sample/test/policy.test.js"
] as const;

export interface StartupValidationInput {
  readonly projectRoot: string;
  readonly config?: NightCourtModelConfig;
  readonly cwd?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export async function validateNightCourtStartup(input: StartupValidationInput): Promise<{
  readonly projectRoot: string;
  readonly model: string | null;
  readonly provider: string;
}> {
  const projectRoot = resolve(input.projectRoot);
  if (resolve(input.cwd ?? process.cwd()) !== projectRoot) {
    throw new Error(`Start NightCourt from its repository root: ${projectRoot}`);
  }
  for (const relativePath of requiredFiles) {
    const path = resolve(projectRoot, relativePath);
    try {
      await access(path);
      await readFile(path);
    } catch {
      throw new Error(`NightCourt startup is missing a required project/fixture file: ${relativePath}`);
    }
  }
  const source = await readFile(resolve(projectRoot, "fixtures/nightcourt-sample/src/policy.js"), "utf8");
  if (!source.includes("return age >= 18;")) {
    throw new Error("NightCourt startup fixture does not match the expected clean source; refusing to begin a tribunal.");
  }
  if (!input.config) return { projectRoot, model: null, provider: "deterministic-fixture" };

  const fetchImpl = input.fetchImpl ?? fetch;
  const tagsUrl = new URL("/api/tags", input.config.baseUrl);
  let response: Response;
  try {
    response = await fetchImpl(tagsUrl, { signal: AbortSignal.timeout(input.timeoutMs ?? 5_000) });
  } catch (error) {
    throw new Error(`Cannot reach local Ollama at ${tagsUrl.origin}; start Ollama and verify its local API (${error instanceof Error ? error.message : String(error)}).`);
  }
  if (!response.ok) throw new Error(`Local Ollama model validation failed with HTTP ${response.status} at ${tagsUrl.origin}/api/tags.`);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Local Ollama returned invalid JSON from /api/tags; model availability is unverified.");
  }
  const models = typeof payload === "object" && payload !== null && Array.isArray((payload as { models?: unknown }).models)
    ? (payload as { models: unknown[] }).models
    : [];
  const names = models.map((model) => typeof model === "object" && model !== null && typeof (model as { name?: unknown }).name === "string"
    ? (model as { name: string }).name
    : null).filter((name): name is string => name !== null);
  if (!names.includes(input.config.model)) {
    throw new Error(`Ollama does not list required model ${input.config.model}; available local models: ${names.join(", ") || "none"}.`);
  }
  return { projectRoot, model: input.config.model, provider: "ollama-local" };
}
