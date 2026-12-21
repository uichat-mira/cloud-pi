/**
 * AGT-119: Web conversation client pure behavior.
 *
 * These tests exercise the browser-independent protocol layer only: SSE framing,
 * seq de-duplication, reconnect backoff, error-code copy and conversation page
 * merging. Browser rendering, real server/model streaming and the manual
 * cancel/offline/410 walkthrough remain separate evidence.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  createEventSequencer,
  createSseParser,
  createTurnAssembler,
  decodeAskEvent,
} from "../web/src/lib/sse.ts";
import {
  describeHttpError,
  describeNetworkError,
  describeSseError,
} from "../web/src/lib/errors.ts";
import {
  mergeConversationPage,
  mergeOlderMessages,
  removeConversation,
  sortConversations,
  terminalMessages,
} from "../web/src/lib/conversations.ts";
import { backoffDelay } from "../web/src/lib/backoff.ts";
import {
  conversationPathId,
  createClientRequestId,
  runPathId,
} from "../web/src/lib/ids.ts";

function conversation(conversationId, updatedAt) {
  return {
    conversationId,
    title: conversationId,
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt,
    turnCount: 0,
    lastRunId: null,
  };
}

test("AGT-119 SSE parser handles split chunks, CRLF, comments and multiple frames", () => {
  const parser = createSseParser();

  assert.deepEqual(parser.push(": ping\n\n"), []);
  assert.deepEqual(parser.push("id: 1\r\nevent: meta\r\ndata: {\"v\":1,"), []);
  const frames = parser.push(
    "\"seq\":1}\r\n\r\nid: 2\nevent: delta\ndata: {\"seq\":2,\"text\":\"你\"}\n\n",
  );
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], {
    id: "1",
    event: "meta",
    data: '{"v":1,"seq":1}',
  });
  assert.deepEqual(frames[1], {
    id: "2",
    event: "delta",
    data: '{"seq":2,"text":"你"}',
  });

  const incomplete = parser.push("id: 3\nevent: delta\ndata: {\"seq\":3,\"text\":\"好\"}");
  assert.deepEqual(incomplete, []);
  const tail = parser.flush();
  assert.equal(tail.length, 1);
  assert.equal(tail[0].event, "delta");
});

test("AGT-119 SSE decoder ignores unknown events/fields and accepts seq from the id", () => {
  const parser = createSseParser();
  const frames = parser.push(
    [
      'id: 1\nevent: meta\ndata: {"v":1,"runId":"r-1","conversationId":"c-1","turnIndex":2,"unknown":"x","seq":1}',
      'id: 2\nevent: future\ndata: {"seq":2,"text":"ignored"}',
      'id: 3\nevent: delta\ndata: {"seq":3,"text":"你","extra":true}',
      'id: 4\nevent: delta\ndata: {"text":"missing-seq"}',
      'id: 5\nevent: error\ndata: {"seq":5,"code":"CANCELLED","message":"stop","retryable":false}',
    ].join("\n\n") + "\n\n",
  );
  const events = frames.map(decodeAskEvent).filter(Boolean);

  assert.equal(events.length, 4);
  assert.equal(events[0].type, "meta");
  assert.equal(events[0].seq, 1);
  assert.equal(events[0].meta.conversationId, "c-1");
  assert.equal(events[0].meta.turnIndex, 2);
  assert.equal(events[1].type, "delta");
  assert.equal(events[1].seq, 3);
  assert.equal(events[1].text, "你");
  // A payload without `data.seq` still uses the frame id, which the contract
  // requires to be identical in well-formed frames.
  assert.equal(events[2].type, "delta");
  assert.equal(events[2].seq, 4);
  assert.equal(events[3].type, "error");
  assert.equal(events[3].code, "CANCELLED");
});

test("AGT-119 turn assembly de-duplicates seq values so replayed deltas never repeat text", () => {
  const assembler = createTurnAssembler(0);

  assert.equal(assembler.apply({ type: "meta", seq: 1, meta: { runId: "r-1" } }), true);
  assert.equal(assembler.apply({ type: "delta", seq: 2, text: "你" }), true);
  assert.equal(assembler.apply({ type: "delta", seq: 2, text: "你" }), false);
  assert.equal(assembler.apply({ type: "delta", seq: 1, text: "旧" }), false);
  assert.equal(assembler.apply({ type: "delta", seq: 3, text: "好" }), true);
  assert.equal(assembler.apply({ type: "delta", seq: 4, text: "。" }), true);
  assert.equal(assembler.apply({ type: "done", seq: 5, finishReason: "stop", usage: null }), true);

  const snapshot = assembler.snapshot();
  assert.equal(snapshot.text, "你好。");
  assert.equal(snapshot.phase, "done");
  assert.equal(snapshot.lastSeq, 5);
  assert.equal(assembler.lastSeq, 5);
});

test("AGT-119 turn assembly maps a CANCELLED error to cancelled and other errors to error", () => {
  const cancelled = createTurnAssembler(0);
  cancelled.apply({ type: "delta", seq: 1, text: "部分" });
  cancelled.apply({ type: "error", seq: 2, code: "CANCELLED", message: "", retryable: false });
  assert.equal(cancelled.snapshot().phase, "cancelled");
  assert.equal(cancelled.snapshot().text, "部分");

  const failed = createTurnAssembler(0);
  failed.apply({ type: "error", seq: 1, code: "UPSTREAM_FAILED", message: "", retryable: true });
  assert.equal(failed.snapshot().phase, "error");
  assert.equal(failed.snapshot().error.code, "UPSTREAM_FAILED");
});

test("AGT-119 sequencer only accepts strictly increasing safe integers", () => {
  const sequencer = createEventSequencer(4);
  assert.equal(sequencer.accept(4), false);
  assert.equal(sequencer.accept(3), false);
  assert.equal(sequencer.accept(Number.NaN), false);
  assert.equal(sequencer.accept(5), true);
  assert.equal(sequencer.lastSeq, 5);
});

test("AGT-119 SSE error codes map to distinct actionable copy", () => {
  const conflict = describeSseError("CONFLICT");
  const rate = describeSseError("RATE_LIMITED", { retryAfterMs: 3_000 });
  const budget = describeSseError("BUDGET_EXCEEDED");
  const cancelled = describeSseError("CANCELLED");
  const expired = describeSseError("EVENTS_EXPIRED");
  const toolBudget = describeSseError("TOOL_BUDGET_EXHAUSTED");

  assert.equal(conflict.kind, "conflict");
  assert.match(conflict.action, /取消|等待/);
  assert.equal(rate.kind, "rate_limited");
  assert.match(rate.action, /3 秒/);
  assert.equal(budget.kind, "budget");
  assert.match(budget.action, /明天|管理员/);
  assert.equal(cancelled.kind, "cancelled");
  assert.equal(cancelled.retryable, false);
  assert.match(expired.detail, /最终回答/);
  assert.equal(toolBudget.kind, "invalid");
  assert.match(toolBudget.title, /工具调用/);
  assert.match(toolBudget.action, /简化/);

  assert.notEqual(conflict.title, rate.title);
  assert.notEqual(rate.title, budget.title);
});

test("AGT-119 HTTP statuses 409/429/402/401 map to actionable, non-silent guidance", () => {
  const conflict = describeHttpError(409, "conflict");
  const rate = describeHttpError(429, "rate_limited", { retryAfterMs: 1_500 });
  const budget = describeHttpError(402, "budget_exceeded");
  const auth = describeHttpError(401, "unauthenticated");
  const denied = describeHttpError(403, "forbidden");
  const csrf = describeHttpError(403, "origin_not_allowed");
  const vision = describeHttpError(422, "unprocessable_entity");
  const network = describeNetworkError();

  assert.equal(conflict.kind, "conflict");
  assert.match(conflict.action, /取消|等待/);
  assert.equal(rate.kind, "rate_limited");
  assert.match(rate.action, /2 秒/);
  assert.equal(budget.kind, "budget");
  assert.equal(auth.kind, "auth");
  assert.match(auth.action, /登录/);
  assert.match(denied.action, /维护者|账号/);
  assert.match(csrf.action, /刷新|登录/);
  assert.equal(vision.kind, "invalid");
  assert.match(vision.title, /不支持图片/);
  assert.match(vision.action, /视觉/);
  assert.equal(network.retryable, true);
});

test("AGT-119 conversation list sorts by updatedAt desc with a stable id tie-break", () => {
  const sorted = sortConversations([
    conversation("c-b", "2026-12-12T01:00:00.000Z"),
    conversation("c-a", "2026-12-12T03:00:00.000Z"),
    conversation("c-d", "2026-12-12T02:00:00.000Z"),
    conversation("c-c", "2026-12-12T02:00:00.000Z"),
  ]);
  assert.deepEqual(
    sorted.map((entry) => entry.conversationId),
    ["c-a", "c-d", "c-c", "c-b"],
  );
});

test("AGT-119 paged conversation merges de-duplicate ids and keep server ordering", () => {
  const first = [
    conversation("c-a", "2026-12-12T03:00:00.000Z"),
    conversation("c-b", "2026-12-12T02:00:00.000Z"),
  ];
  const second = [
    conversation("c-b", "2026-12-12T02:30:00.000Z"),
    conversation("c-c", "2026-12-12T01:00:00.000Z"),
    conversation("c-a", "2026-12-12T00:30:00.000Z"),
  ];
  const merged = mergeConversationPage(first, second);

  assert.deepEqual(
    merged.map((entry) => entry.conversationId),
    ["c-b", "c-c", "c-a"],
  );
  assert.equal(merged.length, 3);
  assert.equal(merged.find((entry) => entry.conversationId === "c-b").updatedAt, "2026-12-12T02:30:00.000Z");
  assert.deepEqual(removeConversation(merged, "c-c").map((entry) => entry.conversationId), ["c-b", "c-a"]);
});

test("AGT-119 only terminal turns are exposed as history", () => {
  const messages = [
    { messageId: "m1", role: "user", content: "已完成", createdAt: "", runId: "r-1", status: "done" },
    { messageId: "m2", role: "assistant", content: "完成", createdAt: "", runId: "r-1", status: "done" },
    { messageId: "m3", role: "user", content: "在飞", createdAt: "", runId: "r-2", status: "done" },
    { messageId: "m4", role: "assistant", content: "", createdAt: "", runId: "r-2", status: "running" },
    { messageId: "m5", role: "assistant", content: "前缀", createdAt: "", runId: "r-3", status: "cancelled" },
  ];
  assert.deepEqual(
    terminalMessages(messages).map((entry) => entry.messageId),
    ["m1", "m2", "m5"],
  );
});

test("AGT-119 older message pages prepend without duplicating a boundary message", () => {
  const older = [
    { messageId: "m1", role: "user", content: "1", createdAt: "", runId: null, status: "done" },
    { messageId: "m2", role: "assistant", content: "2", createdAt: "", runId: null, status: "done" },
  ];
  const newer = [
    { messageId: "m2", role: "assistant", content: "2", createdAt: "", runId: null, status: "done" },
    { messageId: "m3", role: "user", content: "3", createdAt: "", runId: null, status: "done" },
  ];
  assert.deepEqual(mergeOlderMessages(older, newer).map((entry) => entry.messageId), ["m1", "m2", "m3"]);
});

test("AGT-119 reconnect backoff is capped exponential", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map((attempt) => backoffDelay(attempt, { baseMs: 500, maxMs: 10_000, jitter: 1 })),
    [500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000],
  );
  assert.equal(backoffDelay(0, { baseMs: 500, maxMs: 10_000, jitter: 1 }), 500);
});

test("AGT-119 request path ids are strictly validated before encoding", () => {
  assert.equal(conversationPathId("c-20261212T141530-abc123"), "c-20261212T141530-abc123");
  assert.equal(runPathId("r-20261212T141530-abc123"), "r-20261212T141530-abc123");

  for (const value of [
    "c-1",
    "c-20261212T141530-ABC123",
    "c-20261212T141530-abc123/../v1",
    "../oauth/session",
    "c-20261212T141530-abc123?x=1",
    "",
  ]) {
    assert.throws(() => conversationPathId(value), /invalid conversation id/);
  }
  for (const value of ["r-1", "r-20261212T141530-abc123/extra", "../v1/ask", ""]) {
    assert.throws(() => runPathId(value), /invalid run id/);
  }
});

test("AGT-119 client request ids use cryptographically strong randomness", () => {
  const first = createClientRequestId();
  const second = createClientRequestId();
  assert.match(first, /^[0-9a-f-]{36}$/);
  assert.notEqual(first, second);
});
