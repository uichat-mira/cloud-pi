/**
 * AGT-102 restart-recovery fixture: write a running ask run, flush it, then
 * SIGKILL the process so the parent can verify on-disk recovery (no clean exit
 * hooks, no auto-rerun).
 */
import { createAskStore } from "../../src/ask/store.mjs";

const [, , stateDir, accountId, runId] = process.argv;
if (!stateDir || !accountId || !runId) {
  process.stderr.write("usage: ask-run-child.mjs <stateDir> <accountId> <runId>\n");
  process.exit(2);
}

const store = createAskStore({ stateDir });
await store.createAskRun({ accountId, runId });
await store.appendEvent(accountId, runId, { type: "meta", data: { v: 1, model: "test" } });
await store.appendEvent(accountId, runId, { type: "delta", data: { text: "你" } });
await store.appendEvent(accountId, runId, { type: "delta", data: { text: "好" } });

process.stdout.write("READY\n", () => {
  process.kill(process.pid, "SIGKILL");
});
