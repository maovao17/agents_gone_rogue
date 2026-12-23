import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addBoundaryRegression,
  applyKnownMutation,
  fixtureSourceHash,
  prepareWorkspace,
  readWorkspaceText,
  restoreKnownMutation
} from "../src/nightcourt/workspace.ts";
import { requirePass, runFixtureTests } from "../src/nightcourt/test-process.ts";

test("the allowlisted mutant survives original tests, the regression kills it, and restored code passes", async (t) => {
  const runDirectory = await mkdtemp(join(tmpdir(), "nightcourt-workspace-"));
  t.after(() => rm(runDirectory, { recursive: true, force: true }));
  const root = await prepareWorkspace(runDirectory, "test-run");
  const originalHash = await fixtureSourceHash(root);

  const baseline = await runFixtureTests(root, false);
  requirePass(baseline, "baseline");

  const mutation = await applyKnownMutation(root);
  assert.equal(mutation.status, "applied");
  const existingSuiteOnMutant = await runFixtureTests(root, false);
  requirePass(existingSuiteOnMutant, "original suite on mutant");

  await addBoundaryRegression(root, { age: 18, expected: true, rationale: "Threshold boundary." });
  const improvedSuiteOnMutant = await runFixtureTests(root, true);
  assert.notEqual(improvedSuiteOnMutant.exitCode, 0);
  assert.match(`${improvedSuiteOnMutant.stdout}\n${improvedSuiteOnMutant.stderr}`, /NightCourt regression: age 18 is an adult/);

  const restored = await restoreKnownMutation(root);
  assert.equal(restored.sourceSha256, originalHash);
  const cleanImprovedSuite = await runFixtureTests(root, true);
  requirePass(cleanImprovedSuite, "clean improved suite");
});

test("workspace reads reject paths outside the run directory", async (t) => {
  const runDirectory = await mkdtemp(join(tmpdir(), "nightcourt-confine-"));
  t.after(() => rm(runDirectory, { recursive: true, force: true }));
  const root = await prepareWorkspace(runDirectory, "confine-run");
  await assert.rejects(readWorkspaceText(root, "../../../../etc/passwd"), /escapes the NightCourt workspace/);
});

test("workspace setup refuses a reused id with a mismatched sentinel", async (t) => {
  const runDirectory = await mkdtemp(join(tmpdir(), "nightcourt-identity-"));
  t.after(() => rm(runDirectory, { recursive: true, force: true }));
  await prepareWorkspace(runDirectory, "owner-run");
  await assert.rejects(prepareWorkspace(runDirectory, "different-run"), /belongs to a different/);
});
