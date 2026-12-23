import assert from "node:assert/strict";
import test from "node:test";
import { readNightCourtModelConfig } from "../src/nightcourt/config.ts";
import { parseRegressionCase } from "../src/nightcourt/types.ts";

test("provider configuration defaults to local Ollama and never falls back to Echo", () => {
  assert.deepEqual(readNightCourtModelConfig({}), {
    model: "gpt-oss:latest",
    baseUrl: "http://127.0.0.1:11434/v1"
  });
  assert.throws(() => readNightCourtModelConfig({ OMEGA_MODEL: "echo" }), /Echo is not a valid/);
  assert.throws(() => readNightCourtModelConfig({
    OMEGA_MODEL_BASE_URL: "https://models.example/v1"
  }), /placeholder/);
  assert.throws(() => readNightCourtModelConfig({
    OMEGA_MODEL_BASE_URL: "https://api.openai.com/v1"
  }), /local loopback/);
});

test("model configuration rejects credential-bearing endpoint URLs", () => {
  assert.throws(() => readNightCourtModelConfig({
    OMEGA_MODEL: "test-model",
    OMEGA_MODEL_BASE_URL: "https://user:secret@host.invalid/v1"
  }), /credentials/);
});

test("repair output is accepted only as the constrained boundary case", () => {
  assert.deepEqual(parseRegressionCase('{"age":18,"expected":true,"rationale":"Threshold boundary."}'), {
    age: 18,
    expected: true,
    rationale: "Threshold boundary."
  });
  assert.throws(() => parseRegressionCase("```json\n{\"age\":18}\n```"), /one JSON object/);
  assert.throws(() => parseRegressionCase('{"age":20,"expected":true,"rationale":"not boundary"}'), /age=18/);
  assert.throws(() => parseRegressionCase('{"age":18,"expected":true,"rationale":"x","code":"bad"}'), /unsupported fields/);
});
