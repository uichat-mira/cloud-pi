/**
 * Behavioural test for the shared temp-app cleanup helper: one hook per test,
 * services stopped before the directory is removed, and idempotent on repeat.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

function fakeTest() {
  const hooks = [];
  return {
    hooks,
    after(hook) {
      hooks.push(hook);
    },
  };
}

test("temp-app cleanup stops services before removing the directory", async () => {
  const t = fakeTest();
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-temp-app-"));
  await writeFile(join(dir, "state.json"), "{}");

  useTempDir(t, dir);
  const order = [];
  addCleanupStop(t, () => {
    assert.equal(existsSync(join(dir, "state.json")), true, "the directory must still exist while stopping");
    order.push("stop-a");
  });
  addCleanupStop(t, () => order.push("stop-b"));

  assert.equal(t.hooks.length, 1, "a test must register exactly one cleanup hook");
  await t.hooks[0]();

  assert.deepEqual(order, ["stop-a", "stop-b"]);
  assert.equal(existsSync(dir), false, "the directory must be removed after stopping");
});

test("temp-app cleanup is idempotent and a failing stop cannot skip later cleanup", async () => {
  const t = fakeTest();
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-temp-app-"));
  useTempDir(t, dir);

  let calls = 0;
  addCleanupStop(t, () => {
    calls += 1;
    throw new Error("stop failed");
  });
  addCleanupStop(t, () => {
    calls += 1;
  });

  assert.equal(t.hooks.length, 1);
  await assert.rejects(t.hooks[0](), /stop failed/);
  assert.equal(calls, 2, "a throwing stop must not skip the remaining stops");
  assert.equal(existsSync(dir), false, "the directory must be removed even if a stop throws");

  await t.hooks[0]();
  assert.equal(calls, 2, "a repeated cleanup must not re-run stops");
  assert.equal(existsSync(dir), false);
});
