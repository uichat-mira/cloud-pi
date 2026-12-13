/**
 * AGT-133: the shared Feishu/octop account-turn runner.
 *
 * The QR channel reuses the Feishu turn routing instead of copying it. These
 * tests keep the extracted contract honest: account-owned conversation,
 * terminal polling, binding touch, timeout cancellation and abort handling.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createBindingTurnRunner } from "../src/im/binding-turn.mjs";

const ACCOUNT = "acct_turn_owner";

function createHarness({ status = "done", answer = "hello", missingConversation = false } = {}) {
  const calls = { created: [], appended: [], touched: [], cancelled: [] };
  const conversation = {
    async createConversation(payload, scope) {
      calls.created.push({ payload, scope });
      return { conversationId: `conv_${calls.created.length}` };
    },
    async getConversation(conversationId, scope) {
      if (missingConversation) throw Object.assign(new Error("not found"), { code: "not_found" });
      return { conversationId, accountId: scope.accountId };
    },
    async appendMessage(conversationId, payload, scope) {
      calls.appended.push({ conversationId, payload, scope });
      return { runId: "run_1" };
    },
  };
  const ask = {
    async get() {
      return { status, answer };
    },
    async cancel(runId, scope) {
      calls.cancelled.push({ runId, scope });
    },
  };
  const bindings = {
    async touchInbound(payload) {
      calls.touched.push(payload);
    },
  };
  return { calls, conversation, ask, bindings };
}

test("AGT-133 shared turn runner creates an account conversation, polls and touches the binding", async () => {
  const h = createHarness({ missingConversation: true });
  const runner = createBindingTurnRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    conversationTitle: (binding) => `${binding.platform}对话`,
    eventPrefix: "octop",
    pollIntervalMs: 1,
    now: () => 1_000,
  });

  const result = await runner.runAccountTurn({
    accountId: ACCOUNT,
    binding: { platform: "wechat", externalUserId: "wx-user", conversationId: "conv_stale" },
    text: "hi",
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.text, "hello");
  assert.equal(result.conversationId, "conv_1");
  assert.deepEqual(h.calls.created, [{ payload: { title: "wechat对话" }, scope: { accountId: ACCOUNT } }]);
  assert.deepEqual(h.calls.appended[0], {
    conversationId: "conv_1",
    payload: { content: "hi" },
    scope: { accountId: ACCOUNT },
  });
  assert.deepEqual(h.calls.touched, [
    { platform: "wechat", externalUserId: "wx-user", conversationId: "conv_1" },
  ]);
  assert.deepEqual(h.calls.cancelled, []);
});

test("AGT-133 shared turn runner reuses a live conversation and maps run status", async () => {
  const h = createHarness({ status: "error", answer: "" });
  const runner = createBindingTurnRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    conversationTitle: "飞书对话",
    pollIntervalMs: 1,
    now: () => 1_000,
  });

  const result = await runner.runAccountTurn({
    accountId: ACCOUNT,
    binding: { platform: "feishu", externalUserId: "ou_1", conversationId: "conv_live" },
    text: "hi",
  });

  assert.equal(result.status, "failed");
  assert.deepEqual(result.error, { code: "run_failed" });
  assert.equal(h.calls.created.length, 0);
  assert.equal(h.calls.appended[0].conversationId, "conv_live");
});

test("AGT-133 shared turn runner times out, cancels the run and never returns a stale answer", async () => {
  const h = createHarness({ status: "running" });
  let clock = 0;
  const runner = createBindingTurnRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    conversationTitle: "QQ对话",
    pollIntervalMs: 1,
    timeoutMs: 5,
    now: () => (clock += 2),
  });

  const result = await runner.runAccountTurn({
    accountId: ACCOUNT,
    binding: { platform: "qq", externalUserId: "openid", conversationId: "conv_live" },
    text: "hi",
  });

  assert.equal(result.status, "timeout");
  assert.equal(result.text, "");
  assert.deepEqual(result.error, { code: "timeout" });
  assert.deepEqual(h.calls.cancelled, [{ runId: "run_1", scope: { accountId: ACCOUNT } }]);
  assert.deepEqual(h.calls.touched, []);
});

test("AGT-133 shared turn runner honours an aborted signal", async () => {
  const h = createHarness({ status: "running" });
  const controller = new AbortController();
  controller.abort();
  const runner = createBindingTurnRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    conversationTitle: "QQ对话",
    pollIntervalMs: 1,
    now: () => 1_000,
  });

  const result = await runner.runAccountTurn({
    accountId: ACCOUNT,
    binding: { platform: "qq", externalUserId: "openid", conversationId: "conv_live" },
    text: "hi",
    signal: controller.signal,
  });

  assert.equal(result.status, "cancelled");
  assert.equal(h.calls.cancelled.length, 1);
});
