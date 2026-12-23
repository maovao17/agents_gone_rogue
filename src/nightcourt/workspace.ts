import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertRunId, type MutationReceipt, type RegressionCase } from "./types.js";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const fixtureDirectory = resolve(moduleDirectory, "../../fixtures/nightcourt-sample");
const sentinelName = ".nightcourt-run.json";
const sourcePath = "src/policy.js";
const regressionPath = "test/policy.regression.test.js";
const originalLine = "return age >= 18;";
const mutantLine = "return age > 18;";

export function workspacePath(runDirectory: string): string {
  return resolve(runDirectory, "workspace");
}

function containedPath(root: string, relativePath: string): string {
  if (isAbsolute(relativePath)) throw new Error("Workspace paths must be relative.");
  const target = resolve(root, relativePath);
  const fromRoot = relative(root, target);
  if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(fromRoot)) {
    throw new Error(`Path escapes the NightCourt workspace: ${relativePath}`);
  }
  return target;
}

async function sha256(text: string): Promise<string> {
  return createHash("sha256").update(text).digest("hex");
}

export async function prepareWorkspace(runDirectory: string, runId: string): Promise<string> {
  assertRunId(runId);
  await mkdir(runDirectory, { recursive: true });
  const root = workspacePath(runDirectory);
  try {
    const saved = JSON.parse(await readFile(resolve(root, sentinelName), "utf8")) as { runId?: unknown };
    if (saved.runId !== runId) throw new Error("Existing workspace belongs to a different NightCourt run.");
    return root;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const staging = resolve(runDirectory, `.workspace-init-${randomUUID()}`);
  try {
    await cp(fixtureDirectory, staging, { recursive: true, force: false, errorOnExist: true, dereference: false });
    await writeFile(resolve(staging, sentinelName), `${JSON.stringify({ protocol: "nightcourt-workspace/v1", runId }, null, 2)}\n`, { flag: "wx" });
    await rename(staging, root);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return root;
}

export async function readWorkspaceText(root: string, relativePath: string): Promise<string> {
  return readFile(containedPath(root, relativePath), "utf8");
}

export async function applyKnownMutation(root: string): Promise<MutationReceipt> {
  const file = containedPath(root, sourcePath);
  const source = await readFile(file, "utf8");
  const lines = source.split(originalLine);
  if (lines.length === 2) {
    const mutant = lines.join(mutantLine);
    await writeFile(file, mutant, "utf8");
    return { status: "applied", beforeSha256: await sha256(source), afterSha256: await sha256(mutant), file: sourcePath };
  }
  const mutantLines = source.split(mutantLine);
  if (mutantLines.length === 2 && !source.includes(originalLine)) {
    const reconstructedOriginal = mutantLines.join(originalLine);
    return { status: "already_applied", beforeSha256: await sha256(reconstructedOriginal), afterSha256: await sha256(source), file: sourcePath };
  }
  throw new Error("Fixture no longer matches the single allowlisted mutation; refusing to modify it.");
}

export async function restoreKnownMutation(root: string): Promise<{ restored: boolean; sourceSha256: string }> {
  const file = containedPath(root, sourcePath);
  const source = await readFile(file, "utf8");
  if (source.includes(originalLine) && !source.includes(mutantLine)) {
    return { restored: false, sourceSha256: await sha256(source) };
  }
  const lines = source.split(mutantLine);
  if (lines.length !== 2) throw new Error("Cannot restore: source is not the exact allowlisted mutant.");
  const restored = lines.join(originalLine);
  await writeFile(file, restored, "utf8");
  return { restored: true, sourceSha256: await sha256(restored) };
}

export async function addBoundaryRegression(root: string, testCase: RegressionCase): Promise<string> {
  if (testCase.age !== 18 || testCase.expected !== true) throw new Error("Only the approved age-18 regression case is accepted.");
  const file = containedPath(root, regressionPath);
  const content = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { isAdult } from "../src/policy.js";',
    "",
    'test("NightCourt regression: age 18 is an adult", () => {',
    `  assert.equal(isAdult(${JSON.stringify(testCase.age)}), ${JSON.stringify(testCase.expected)});`,
    "});",
    ""
  ].join("\n");
  try {
    const existing = await readFile(file, "utf8");
    if (existing !== content) throw new Error("Existing regression test differs from the validated case; refusing to overwrite it.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, { flag: "wx" });
  }
  return regressionPath;
}

export async function fixtureSourceHash(root: string): Promise<string> {
  return sha256(await readWorkspaceText(root, sourcePath));
}
