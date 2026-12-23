import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  FileOmegaDurableTaskJournalStore,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch
} from "@future-agi/omega-core";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const workerPath = fileURLToPath(new URL("./helpers/durable-crash-worker.ts", import.meta.url));

test("Omega file journal survives process exit and does not rerun completed activities", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "nightcourt-durable-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journalPath = join(directory, "journal.jsonl");
  const countPath = join(directory, "completed-count.txt");
  const child = spawnSync(process.execPath, ["--import", "tsx", workerPath, journalPath, countPath], {
    cwd: projectRoot,
    encoding: "utf8",
    timeout: 30_000
  });
  assert.equal(child.status, 86, child.stderr || child.stdout);
  assert.equal(await readFile(countPath, "utf8"), "1");

  const journal = new FileOmegaDurableTaskJournalStore(journalPath, { maxTerminalRecords: Infinity });
  const plan = await planOmegaDurableTaskRecovery({
    taskId: "nightcourt-crash-test",
    epochId: "nightcourt-crash-test-epoch",
    journal,
    expectedStepIds: ["completed-before-crash", "crash-after-start"],
    staleAfterMs: 0
  });
  assert.deepEqual(plan.unsafeStartedStepIds, ["crash-after-start"]);

  const receipt = await runOmegaDurableTaskEpoch({
    taskId: "nightcourt-crash-test",
    epochId: "nightcourt-crash-test-epoch",
    journal,
    takeOverStepIds: plan.unsafeStartedStepIds,
    steps: [
      {
        stepId: "completed-before-crash",
        stepKind: "activity",
        handler: async () => {
          const count = Number(await readFile(countPath, "utf8")) + 1;
          await writeFile(countPath, String(count));
          return { result: { count } };
        }
      },
      {
        stepId: "crash-after-start",
        stepKind: "activity",
        handler: () => ({ result: { recovered: true } })
      }
    ]
  });
  assert.equal(receipt.status, "succeeded");
  assert.equal(await readFile(countPath, "utf8"), "1");
});
