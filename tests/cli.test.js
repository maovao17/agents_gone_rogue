import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = fileURLToPath(new URL("../src/nightcourt/cli.ts", import.meta.url));

function runCli(...args) {
  return spawnSync(process.execPath, ["--import", "tsx", cliPath, ...args], {
    cwd: projectRoot,
    encoding: "utf8"
  });
}

test("CLI help documents NightCourt scope, reports, and six-hour operations", () => {
  const result = runCli("--help");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /local Ollama/);
  assert.match(result.stdout, /six-hour resume\|status\|logs\|stop/);
  assert.match(result.stdout, /no arbitrary repository support/);
  const sixHour = runCli("six-hour", "--help");
  assert.equal(sixHour.status, 0, sixHour.stderr);
  assert.match(sixHour.stdout, /six-hour start.*resume.*status.*logs.*stop/);
});

test("CLI rejects unknown run arguments before startup or model execution", () => {
  const result = runCli("run", "--not-a-nightcourt-flag");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported argument/);
});
