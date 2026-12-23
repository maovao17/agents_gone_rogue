import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { validateNightCourtStartup } from "../src/nightcourt/startup.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const config = { model: "gpt-oss:latest", baseUrl: "http://127.0.0.1:11434/v1" };

test("live startup validates repository, fixture, local API, and exact Ollama model before running", async () => {
  let calls = 0;
  const result = await validateNightCourtStartup({
    projectRoot,
    cwd: projectRoot,
    config,
    fetchImpl: async (url) => {
      calls += 1;
      assert.equal(String(url), "http://127.0.0.1:11434/api/tags");
      return new Response(JSON.stringify({ models: [{ name: "gpt-oss:latest" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.provider, "ollama-local");
  assert.equal(result.model, "gpt-oss:latest");
});

test("live startup rejects a wrong working directory and a missing local model", async () => {
  await assert.rejects(validateNightCourtStartup({ projectRoot, cwd: "/tmp", config }), /repository root/);
  await assert.rejects(validateNightCourtStartup({
    projectRoot,
    cwd: projectRoot,
    config,
    fetchImpl: async () => new Response(JSON.stringify({ models: [{ name: "other:latest" }] }), { status: 200 })
  }), /does not list required model/);
});

test("deterministic startup still validates project and fixture files without contacting Ollama", async () => {
  const result = await validateNightCourtStartup({ projectRoot, cwd: projectRoot });
  assert.equal(result.provider, "deterministic-fixture");
  assert.equal(result.model, null);
});
