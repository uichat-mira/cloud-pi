/**
 * AGT-131: per-account workspace filesystem tools (list/read/write/search).
 *
 * The workspace store, path jail, quota, audit log and governed tool layer are
 * real. Only the model runtime is a deterministic double where a conversation
 * turn executes `workspace_write`.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createWorkspaceTools } from "../src/conversation/workspace-tools.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import {
  WORKSPACE_ERROR,
  createWorkspaceStore,
} from "../src/workspace/store.mjs";
import { useTempDir } from "./helpers/temp-app.mjs";

const NOW_MS = Date.parse("2026-12-13T09:00:00.000Z");
const ACCOUNT_A = "acct_workspace_a";
const ACCOUNT_B = "acct_workspace_b";
const RUN_ID = "r-20261213T090000-abc123";

function now() {
  return new Date(NOW_MS);
}

async function workspaceRoot(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt131-"));
  useTempDir(t, dir);
  return dir;
}

function toolMap(tools) {
  return new Map(tools.map((tool) => [tool.name, tool]));
}

async function run(tool, params, signal) {
  return await tool.execute("call-1", params, signal, undefined, {});
}

function rejectsWith(code) {
  return (error) => error?.code === code;
}

test("AGT-131 writes, lists and reads a workspace file; overwrite needs an explicit flag", async (t) => {
  const dir = await workspaceRoot(t);
  const store = createWorkspaceStore({ stateDir: dir, env: {}, now });
  const tools = toolMap(
    createWorkspaceTools({
      workspaceStore: store,
      accountId: ACCOUNT_A,
      runId: RUN_ID,
      approval: { autoApprove: true },
    }),
  );

  const written = await run(tools.get("workspace_write"), { path: "notes/a.md", content: "hello workspace" });
  assert.equal(written.isError, undefined, JSON.stringify(written));
  assert.equal(written.details.path, "notes/a.md");
  assert.equal(written.details.bytes, Buffer.byteLength("hello workspace"));
  assert.equal(written.details.overwritten, false);

  const listed = await run(tools.get("workspace_list"), {});
  assert.equal(listed.details.entries.length, 1);
  assert.deepEqual(listed.details.entries[0], {
    name: "notes",
    path: "notes",
    type: "directory",
    size: null,
  });
  assert.match(listed.content[0].text, /dir {2}notes\//);

  const nested = await run(tools.get("workspace_list"), { path: "notes" });
  assert.deepEqual(nested.details.entries.map((entry) => entry.path), ["notes/a.md"]);

  const read = await run(tools.get("workspace_read"), { path: "notes/a.md" });
  assert.equal(read.content[0].text, "hello workspace");
  assert.equal(read.details.bytes, Buffer.byteLength("hello workspace"));
  assert.match(read.details.sha256, /^[a-f0-9]{64}$/);

  const refused = await run(tools.get("workspace_write"), { path: "notes/a.md", content: "replacement" });
  assert.equal(refused.isError, true);
  assert.equal(refused.details.error, WORKSPACE_ERROR.CONFLICT);
  assert.match(refused.content[0].text, /overwrite=true/);

  const replaced = await run(tools.get("workspace_write"), {
    path: "notes/a.md",
    content: "replacement",
    overwrite: true,
  });
  assert.equal(replaced.isError, undefined, JSON.stringify(replaced));
  assert.equal(replaced.details.overwritten, true);
  assert.equal(replaced.details.backup, ".backup/notes/a.md");

  const reread = await run(tools.get("workspace_read"), { path: "notes/a.md" });
  assert.equal(reread.content[0].text, "replacement");

  const backup = await readFile(join(dir, "workspaces", ACCOUNT_A, ".backup", "notes", "a.md"), "utf8");
  assert.equal(backup, "hello workspace");
  const after = await run(tools.get("workspace_list"), { path: "notes" });
  assert.deepEqual(after.details.entries.map((entry) => entry.name), ["a.md"], "backups stay hidden");
});

test("AGT-131 refuses traversal, absolute paths and symlink escapes", async (t) => {
  const dir = await workspaceRoot(t);
  const store = createWorkspaceStore({ stateDir: dir, env: {}, now });
  await store.list(ACCOUNT_A, {});
  const accountRoot = join(dir, "workspaces", ACCOUNT_A);
  const outside = join(dir, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "secret.md"), "OUTSIDE-SECRET", "utf8");
  await symlink(join(outside, "secret.md"), join(accountRoot, "escape.md"));
  await symlink(outside, join(accountRoot, "escape-dir"));

  await assert.rejects(store.write(ACCOUNT_A, { path: "../escape.md", content: "x" }), rejectsWith(WORKSPACE_ERROR.PATH_ESCAPE));
  await assert.rejects(
    store.write(ACCOUNT_A, { path: join(outside, "absolute.md"), content: "x" }),
    rejectsWith(WORKSPACE_ERROR.INVALID_PATH),
  );
  await assert.rejects(store.read(ACCOUNT_A, { path: "escape.md" }), rejectsWith(WORKSPACE_ERROR.SYMLINK_REJECTED));
  await assert.rejects(
    store.read(ACCOUNT_A, { path: "escape-dir/secret.md" }),
    rejectsWith(WORKSPACE_ERROR.SYMLINK_REJECTED),
  );
  await assert.rejects(
    store.write(ACCOUNT_A, { path: "escape-dir/pwn.md", content: "x" }),
    rejectsWith(WORKSPACE_ERROR.SYMLINK_REJECTED),
  );
  assert.equal(existsSync(join(outside, "pwn.md")), false, "a write must not follow a symlink out of the workspace");

  // Listing never follows a symlink, and search never traverses into one.
  const listed = await store.list(ACCOUNT_A, {});
  assert.equal(listed.entries.some((entry) => entry.name === "escape.md"), false);
  assert.equal(listed.entries.some((entry) => entry.name === "escape-dir"), false);
  const searched = await store.search(ACCOUNT_A, { query: "OUTSIDE-SECRET" });
  assert.deepEqual(searched.results, []);
});

test("AGT-131 workspaces are account isolated and do not leak existence across accounts", async (t) => {
  const dir = await workspaceRoot(t);
  const store = createWorkspaceStore({ stateDir: dir, env: {}, now });
  const toolsA = toolMap(
    createWorkspaceTools({ workspaceStore: store, accountId: ACCOUNT_A, runId: RUN_ID, approval: { autoApprove: true } }),
  );
  const toolsB = toolMap(
    createWorkspaceTools({ workspaceStore: store, accountId: ACCOUNT_B, runId: RUN_ID, approval: { autoApprove: true } }),
  );

  const written = await run(toolsA.get("workspace_write"), { path: "notes/a.md", content: "alpha-secret" });
  assert.equal(written.isError, undefined, JSON.stringify(written));

  const listB = await run(toolsB.get("workspace_list"), {});
  assert.deepEqual(listB.details.entries, []);
  const readB = await run(toolsB.get("workspace_read"), { path: "notes/a.md" });
  assert.equal(readB.isError, true);
  assert.equal(readB.details.error, WORKSPACE_ERROR.NOT_FOUND);
  const searchB = await run(toolsB.get("workspace_search"), { query: "alpha-secret" });
  assert.deepEqual(searchB.details.results, []);

  const writeB = await run(toolsB.get("workspace_write"), { path: "notes/a.md", content: "beta" });
  assert.equal(writeB.isError, undefined, JSON.stringify(writeB));
  const readA = await run(toolsA.get("workspace_read"), { path: "notes/a.md" });
  assert.equal(readA.content[0].text, "alpha-secret");
  const readBNow = await run(toolsB.get("workspace_read"), { path: "notes/a.md" });
  assert.equal(readBNow.content[0].text, "beta");
});

test("AGT-131 search bounds results and bytes with an explicit truncation notice", async (t) => {
  const dir = await workspaceRoot(t);
  const resultStore = createWorkspaceStore({ stateDir: dir, env: {}, now, maxSearchResults: 3 });
  await resultStore.list(ACCOUNT_A, {});
  for (let index = 0; index < 6; index += 1) {
    await resultStore.write(ACCOUNT_A, {
      path: `notes/n${index}.md`,
      content: `needle result ${index} ${"x".repeat(40)}`,
      runId: RUN_ID,
    });
  }

  const limited = await resultStore.search(ACCOUNT_A, { query: "needle", limit: 10 });
  assert.equal(limited.results.length, 3);
  assert.equal(limited.truncated, true);
  assert.match(limited.notice, /truncated/);

  const byteStore = createWorkspaceStore({
    stateDir: dir,
    env: {},
    now,
    maxSearchResults: 50,
    maxSearchResultBytes: 80,
    maxSnippetChars: 30,
  });
  const byteLimited = await byteStore.search(ACCOUNT_A, { query: "needle", limit: 50 });
  assert.equal(byteLimited.truncated, true);
  assert.match(byteLimited.notice, /truncated/);
  assert.equal(byteLimited.bytes <= 80, true, `returned ${byteLimited.bytes} bytes`);
  assert.equal(byteLimited.results.length > 0, true);

  const byName = await resultStore.search(ACCOUNT_A, { name: "**/*.md" });
  assert.equal(byName.results.length, 6);
  assert.deepEqual(byName.results.map((entry) => entry.path), [
    "notes/n0.md",
    "notes/n1.md",
    "notes/n2.md",
    "notes/n3.md",
    "notes/n4.md",
    "notes/n5.md",
  ]);

  const contentAndName = await resultStore.search(ACCOUNT_A, { name: "**/n1.md", query: "needle" });
  assert.deepEqual(contentAndName.results.map((entry) => entry.path), ["notes/n1.md"]);
});

test("AGT-131 every write is audited without the file body", async (t) => {
  const dir = await workspaceRoot(t);
  const store = createWorkspaceStore({ stateDir: dir, env: {}, now });
  const content = "AUDIT_SECRET_BODY_4721";
  await store.write(ACCOUNT_A, { path: "notes/audit.md", content, runId: RUN_ID });
  await store.write(ACCOUNT_A, { path: "notes/audit.md", content: "replacement", overwrite: true, runId: RUN_ID });

  const records = await store.readAudit(ACCOUNT_A);
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((record) => record.action),
    ["write", "overwrite"],
  );
  for (const record of records) {
    assert.equal(record.accountId, ACCOUNT_A);
    assert.equal(record.path, "notes/audit.md");
    assert.equal(record.runId, RUN_ID);
    assert.equal(Number.isInteger(record.bytes), true);
    assert.equal(typeof record.at, "string");
  }
  const raw = await readFile(join(dir, "workspace-audit", ACCOUNT_A, "audit.jsonl"), "utf8");
  assert.equal(raw.includes(content), false, "the audit log must not contain file contents");
});

test("AGT-131 byte quota refuses an oversized write", async (t) => {
  const dir = await workspaceRoot(t);
  const store = createWorkspaceStore({ stateDir: dir, env: {}, now, maxTotalBytes: 20 });
  await store.write(ACCOUNT_A, { path: "a.md", content: "0123456789", runId: RUN_ID });
  await assert.rejects(
    store.write(ACCOUNT_A, { path: "b.md", content: "01234567890", runId: RUN_ID }),
    (error) => error?.code === WORKSPACE_ERROR.QUOTA_EXCEEDED && /byte quota/.test(error.message),
  );
  await store.write(ACCOUNT_A, { path: "a.md", content: "abcdefghij", overwrite: true, runId: RUN_ID });

  const filesStore = createWorkspaceStore({ stateDir: dir, env: {}, now, maxFiles: 1 });
  await filesStore.write(ACCOUNT_B, { path: "one.md", content: "1", runId: RUN_ID });
  await assert.rejects(
    filesStore.write(ACCOUNT_B, { path: "two.md", content: "2", runId: RUN_ID }),
    (error) => error?.code === WORKSPACE_ERROR.QUOTA_EXCEEDED && /file quota/.test(error.message),
  );
});

test("AGT-131 write approval is required by default and configurable by threshold", async (t) => {
  const dir = await workspaceRoot(t);
  const store = createWorkspaceStore({ stateDir: dir, env: {}, now });
  const denied = toolMap(createWorkspaceTools({ workspaceStore: store, accountId: ACCOUNT_A, runId: RUN_ID }));
  const deniedWrite = await run(denied.get("workspace_write"), { path: "notes/denied.md", content: "x" });
  assert.equal(deniedWrite.isError, true);
  assert.equal(deniedWrite.details.error, "approval_required");
  assert.equal(existsSync(join(dir, "workspaces", ACCOUNT_A, "notes", "denied.md")), false);

  const threshold = toolMap(
    createWorkspaceTools({
      workspaceStore: store,
      accountId: ACCOUNT_A,
      runId: RUN_ID,
      approval: { autoApproveMaxBytes: 5 },
    }),
  );
  const allowed = await run(threshold.get("workspace_write"), { path: "notes/small.md", content: "12345" });
  assert.equal(allowed.isError, undefined, JSON.stringify(allowed));
  const refused = await run(threshold.get("workspace_write"), { path: "notes/large.md", content: "123456" });
  assert.equal(refused.isError, true);
  assert.equal(refused.details.error, "approval_required");

  // Read/list/search never need approval.
  const read = await run(threshold.get("workspace_read"), { path: "notes/small.md" });
  assert.equal(read.content[0].text, "12345");
  const list = await run(threshold.get("workspace_list"), {});
  assert.equal(list.isError, undefined);
  const search = await run(threshold.get("workspace_search"), { query: "12345" });
  assert.equal(search.details.results.length, 1);

  const callback = toolMap(
    createWorkspaceTools({
      workspaceStore: store,
      accountId: ACCOUNT_A,
      runId: RUN_ID,
      approval: { approve: async ({ path }) => path === "notes/callback.md" },
    }),
  );
  const approved = await run(callback.get("workspace_write"), { path: "notes/callback.md", content: "ok" });
  assert.equal(approved.isError, undefined, JSON.stringify(approved));
  const rejected = await run(callback.get("workspace_write"), { path: "notes/other.md", content: "no" });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.details.error, "approval_required");
});

test("AGT-131 text-only, size and pagination limits are enforced", async (t) => {
  const dir = await workspaceRoot(t);
  const store = createWorkspaceStore({ stateDir: dir, env: {}, now, maxReadBytes: 5, maxWriteBytes: 20 });
  await assert.rejects(
    store.write(ACCOUNT_A, { path: "notes/a.bin", content: "x" }),
    rejectsWith(WORKSPACE_ERROR.UNSUPPORTED_TYPE),
  );
  await store.list(ACCOUNT_A, {});
  const accountRoot = join(dir, "workspaces", ACCOUNT_A);
  await writeFile(join(accountRoot, "binary.md"), Buffer.from([0x00, 0x01, 0x02]));
  await assert.rejects(store.read(ACCOUNT_A, { path: "binary.md" }), rejectsWith(WORKSPACE_ERROR.BINARY_FILE));
  await writeFile(join(accountRoot, "long.md"), "0123456789", "utf8");
  await assert.rejects(store.read(ACCOUNT_A, { path: "long.md" }), rejectsWith(WORKSPACE_ERROR.TOO_LARGE));
  await assert.rejects(
    store.write(ACCOUNT_A, { path: "notes/big.md", content: "x".repeat(21) }),
    rejectsWith(WORKSPACE_ERROR.TOO_LARGE),
  );

  for (let index = 0; index < 3; index += 1) {
    await store.write(ACCOUNT_A, { path: `page/f${index}.md`, content: `file ${index}`, runId: RUN_ID });
  }
  const first = await store.list(ACCOUNT_A, { path: "page", limit: 2 });
  assert.equal(first.entries.length, 2);
  assert.equal(first.truncated, true);
  assert.equal(typeof first.nextCursor, "string");
  const second = await store.list(ACCOUNT_A, { path: "page", limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.entries.map((entry) => entry.name), ["f2.md"]);
  assert.equal(second.truncated, false);
});

test("AGT-131 a conversation turn can write to the workspace and the audit names the run", async (t) => {
  const dir = await workspaceRoot(t);
  const stateDir = join(dir, "state");
  const askStore = createAskStore({ stateDir, env: {}, now });
  const conversationStore = createConversationStore({ stateDir, env: {}, now });
  const memoryStore = createMemoryStore({ stateDir, env: {}, now });
  const workspaceStore = createWorkspaceStore({ stateDir, env: {}, now });

  let toolNames = [];
  let toolResult = null;
  const runtime = {
    model: { providerId: "fake", modelId: "fake-runtime" },
    async run(_prompt, { customTools, onEvent } = {}) {
      toolNames = (customTools ?? []).map((tool) => tool.name);
      const write = (customTools ?? []).find((tool) => tool.name === "workspace_write");
      toolResult = write
        ? await write.execute("call-1", { path: "notes/turn.md", content: "from-turn" }, undefined, undefined, {})
        : null;
      const text = toolResult?.isError ? "tool-error" : "tool-ok";
      onEvent?.({ type: "text_delta", delta: text });
      return { status: "succeeded", text, stopReason: "stop", durationMs: 1, usage: { input: 1, output: 1 } };
    },
  };
  const askService = createAskService({ store: askStore, runtime, now, quota: false });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask: askService,
    now,
    workspaceStore,
    workspaceApproval: { autoApprove: true },
  });

  const created = await conversation.createConversation({}, { accountId: ACCOUNT_A });
  const appended = await conversation.appendMessage(
    created.conversationId,
    { content: "请把结果保存到 notes/turn.md" },
    { accountId: ACCOUNT_A },
  );
  assert.equal(appended.reused, false);

  let runRecord = null;
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    runRecord = await askService.get(appended.runId, { accountId: ACCOUNT_A });
    if (["done", "error", "cancelled"].includes(runRecord.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(runRecord.status, "done");
  assert.equal(toolResult.isError, undefined, JSON.stringify(toolResult));
  assert.deepEqual(toolNames.sort(), ["memory_write", "workspace_list", "workspace_read", "workspace_search", "workspace_write"]);

  const stored = await workspaceStore.read(ACCOUNT_A, { path: "notes/turn.md" });
  assert.equal(stored.text, "from-turn");
  const audit = await workspaceStore.readAudit(ACCOUNT_A);
  const record = audit.at(-1);
  assert.equal(record.accountId, ACCOUNT_A);
  assert.equal(record.path, "notes/turn.md");
  assert.equal(record.bytes, Buffer.byteLength("from-turn"));
  assert.equal(record.runId, appended.runId, "audit must name the ask run that performed the write");
});
