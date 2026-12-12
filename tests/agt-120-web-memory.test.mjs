/**
 * AGT-120: Web memory panel protocol layer.
 *
 * Browser rendering and the real memory endpoint are covered by the AGT-117
 * HTTP tests plus manual T3 evidence. These tests protect the pure ordering,
 * paging, deletion-state and path/CSRF behavior the panel depends on.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { describeMemoryDeleteFailure } from "../web/src/lib/errors.ts";
import { memoryPathId } from "../web/src/lib/ids.ts";
import {
  memorySourceDetached,
  nextMemoryLimit,
  removeMemory,
  sortMemories,
} from "../web/src/lib/memory.ts";

const CREATED_AT = "2026-12-12T00:00:00.000Z";

function memory(memoryId, lastUsedAt, sourceConversationId = null) {
  return {
    memoryId,
    content: `memory content ${memoryId}`,
    tags: [],
    sourceConversationId,
    sourceMessageId: null,
    createdAt: CREATED_AT,
    lastUsedAt,
  };
}

test("AGT-120 memory ids are strictly validated and encoded before use in a path", () => {
  assert.equal(memoryPathId("m-20261212T141530-abc123"), "m-20261212T141530-abc123");

  for (const value of [
    "m-1",
    "m-20261212T141530-ABC123",
    "m-20261212T141530-abc123/../v1",
    "../v1/memory",
    "m-20261212T141530-abc123?x=1",
    "",
  ]) {
    assert.throws(() => memoryPathId(value), /invalid memory id/);
  }
});

test("AGT-120 memory list sorts by lastUsedAt desc with the server tie-break", () => {
  const sorted = sortMemories([
    memory("m-20261212T141530-aaa001", "2026-12-12T01:00:00.000Z"),
    memory("m-20261212T141530-bbb002", "2026-12-12T03:00:00.000Z"),
    memory("m-20261212T141530-ccc003", "2026-12-12T02:00:00.000Z"),
    memory("m-20261212T141530-ddd004", "2026-12-12T02:00:00.000Z"),
  ]);

  assert.deepEqual(
    sorted.map((entry) => entry.memoryId),
    [
      "m-20261212T141530-bbb002",
      "m-20261212T141530-ddd004",
      "m-20261212T141530-ccc003",
      "m-20261212T141530-aaa001",
    ],
  );
});

test("AGT-120 memory paging grows the limit only while the server total has more", () => {
  assert.equal(nextMemoryLimit(0, 100), 20);
  assert.equal(nextMemoryLimit(20, 100), 40);
  assert.equal(nextMemoryLimit(80, 100), 100);
  assert.equal(nextMemoryLimit(100, 100), null);
  assert.equal(nextMemoryLimit(0, 5), 5);
  assert.equal(nextMemoryLimit(5, 5), null);
  assert.equal(nextMemoryLimit(180, 250), 200);
  assert.equal(nextMemoryLimit(200, 250), null);
  assert.equal(nextMemoryLimit(0, 0), null);
  assert.equal(nextMemoryLimit(Number.NaN, 10), null);
});

test("AGT-120 deleting a memory removes only that entry from the loaded page", () => {
  const current = [
    memory("m-20261212T141530-aaa001", "2026-12-12T03:00:00.000Z"),
    memory("m-20261212T141530-bbb002", "2026-12-12T02:00:00.000Z"),
  ];
  assert.deepEqual(
    removeMemory(current, "m-20261212T141530-aaa001").map((entry) => entry.memoryId),
    ["m-20261212T141530-bbb002"],
  );
  assert.equal(removeMemory(current, "m-20261212T141530-missing").length, 2);
});

test("AGT-120 a retained memory reports its source conversation as detached", () => {
  assert.equal(memorySourceDetached(memory("m-20261212T141530-aaa001", CREATED_AT)), true);
  assert.equal(
    memorySourceDetached(memory("m-20261212T141530-aaa001", CREATED_AT, "c-20261212T141530-abc123")),
    false,
  );
});

test("AGT-120 memory deletion maps 404 to an explicit not-found message, never a 500", () => {
  const missing = describeMemoryDeleteFailure(404, "not_found");
  assert.equal(missing.kind, "not_found");
  assert.match(missing.title, /不存在/);
  assert.match(missing.action, /刷新/);
  assert.equal(missing.retryable, false);

  const serverError = describeMemoryDeleteFailure(500, "internal_error");
  assert.equal(serverError.kind, "transient");
  assert.equal(serverError.retryable, true);
});
