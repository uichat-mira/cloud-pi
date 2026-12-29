import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { useTempDir } from "./helpers/temp-app.mjs";
import { createEvidence } from "../scripts/agt-03x/lib/harness.mjs";

test("scenario dry-run only writes JSONL when requested, keeping stdout and the gate intact", (t) => {
  const root = useTempDir(t, mkdtempSync(join(tmpdir(), "cloud-pi-dry-")));
  const bundle = join(root, "scripts", "agt-03x");
  cpSync(new URL("../scripts/agt-03x/", import.meta.url), bundle, { recursive: true });
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [join(bundle, "d-failure-modes.mjs"), "--dry-run", ...args], {
      cwd: root, encoding: "utf8",
    });
    assert.equal(result.status, 3, result.stderr);
    assert.equal(JSON.parse(result.stdout.trim().split("\n").at(-1)).status, "blocker");
    return result.stdout;
  };
  invoke();
  assert.deepEqual(readdirSync(root), ["scripts"]);
  const out = join(root, "out", "run.jsonl");
  const transcript = invoke("--evidence", out);
  assert.equal(readFileSync(out, "utf8"), transcript);
  assert.throws(() => createEvidence().emit({ event: "x", messageId: "sensitive" }), /whitelist/);
});
