import { readFile, writeFile } from "node:fs/promises";
import { FileOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@future-agi/omega-core";

const [journalPath, countPath] = process.argv.slice(2);
if (!journalPath || !countPath) throw new Error("worker requires journal and count paths");
const journal = new FileOmegaDurableTaskJournalStore(journalPath, { maxTerminalRecords: Infinity });

await runOmegaDurableTaskEpoch({
  taskId: "nightcourt-crash-test",
  epochId: "nightcourt-crash-test-epoch",
  journal,
  steps: [
    {
      stepId: "completed-before-crash",
      stepKind: "activity",
      handler: async () => {
        const prior = await readFile(countPath, "utf8").catch(() => "0");
        const count = Number(prior) + 1;
        await writeFile(countPath, String(count));
        return { result: { count } };
      }
    },
    {
      stepId: "crash-after-start",
      stepKind: "activity",
      handler: () => {
        process.exit(86);
        return { result: { unreachable: true } };
      }
    }
  ]
});
