import { spawn } from "node:child_process";
import type { TestRunReceipt } from "./types.js";

const outputLimit = 200_000;

export function runFixtureTests(workspace: string, includeRegression: boolean, timeoutMs = 30_000): Promise<TestRunReceipt> {
  const files = includeRegression
    ? ["test/policy.test.js", "test/policy.regression.test.js"]
    : ["test/policy.test.js"];
  const command = [process.execPath, "--test", ...files];
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const child = spawn(process.execPath, command.slice(1), {
      cwd: workspace,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: workspace,
        TMPDIR: workspace,
        NODE_ENV: "test"
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const append = (current: string, chunk: Buffer): string => (current + chunk.toString("utf8")).slice(-outputLimit);
    child.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ command, exitCode, signal, timedOut, durationMs: Date.now() - startedAt, stdout, stderr });
    };
    child.once("error", (error) => {
      stderr = `${stderr}\n${error.message}`.slice(-outputLimit);
      finish(null, null);
    });
    child.once("close", (code, signal) => finish(code, signal));
  });
}

export function requirePass(receipt: TestRunReceipt, label: string): void {
  if (receipt.exitCode !== 0 || receipt.timedOut) {
    throw new Error(`${label} failed (exit=${String(receipt.exitCode)}, timeout=${receipt.timedOut}).\n${receipt.stdout}\n${receipt.stderr}`);
  }
}
