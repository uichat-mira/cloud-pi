/**
 * AGT-129: account-scoped IM binding, Feishu private-chat gate and Web surface.
 *
 * The real binding store, conversation/ask stores, conversation service and
 * loopback HTTP server are exercised. Only the model runtime is a deterministic
 * double and the Feishu transport is not opened (no real app credentials here).
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createImBindingService } from "../src/im/bindings.mjs";
import { BIND_REPLIES, createFeishuBindingRunner } from "../src/im/feishu-binding.mjs";
import {
  assertAccountIsolation,
  startApi as startImApi,
  startHarness as startImHarness,
} from "./helpers/octop-fixture.mjs";

const ACCOUNT_A = "acct_im_alice";
const ACCOUNT_B = "acct_im_bob";
const PUBLIC_ORIGIN = "https://pi.6260381.xyz";

function startHarness(t) {
  return startImHarness(t, {
    prefix: "cloud-pi-agt129-",
    withOctop: false,
    bindings: { tokenTtlMs: 600_000, feishuAppId: "cli_abcdef0123456789" },
  });
}

test("AGT-129 binding tokens are one-time, short-lived and revocable", async (t) => {
  const h = await startHarness(t);

  const tokenA = await h.bindings.createBindToken({ accountId: ACCOUNT_A, platform: "feishu" });
  assert.match(tokenA.command, /^\/bind [A-Za-z0-9_-]{16,}$/);
  assert.ok(tokenA.appLink.includes("appId=cli_abcdef0123456789"));

  const bound = await h.bindings.bindFromInbound({
    platform: "feishu",
    externalUserId: "ou_alice",
    token: tokenA.token,
  });
  assert.equal(bound.ok, true);
  assert.equal((await h.bindings.resolveInbound({ platform: "feishu", externalUserId: "ou_alice" })).accountId, ACCOUNT_A);

  // One-time: the same token can never bind a second identity/account.
  const replay = await h.bindings.bindFromInbound({
    platform: "feishu",
    externalUserId: "ou_alice_2",
    token: tokenA.token,
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "invalid_token");

  // Generating a new token revokes the previous unredeemed one.
  const first = await h.bindings.createBindToken({ accountId: ACCOUNT_B, platform: "feishu" });
  const second = await h.bindings.createBindToken({ accountId: ACCOUNT_B, platform: "feishu" });
  const stale = await h.bindings.bindFromInbound({
    platform: "feishu",
    externalUserId: "ou_bob",
    token: first.token,
  });
  assert.equal(stale.ok, false);
  const fresh = await h.bindings.bindFromInbound({
    platform: "feishu",
    externalUserId: "ou_bob",
    token: second.token,
  });
  assert.equal(fresh.ok, true);

  // Expiry: a token generated now must be rejected after its TTL.
  const expiring = await h.bindings.createBindToken({ accountId: ACCOUNT_A, platform: "feishu" });
  h.clock.advance(600_001);
  const expired = await h.bindings.bindFromInbound({
    platform: "feishu",
    externalUserId: "ou_alice",
    token: expiring.token,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, "expired_token");
});

test("AGT-129 one IM identity cannot be silently moved to another account", async (t) => {
  const h = await startHarness(t);
  const tokenA = await h.bindings.createBindToken({ accountId: ACCOUNT_A, platform: "feishu" });
  await h.bindings.bindFromInbound({ platform: "feishu", externalUserId: "ou_shared", token: tokenA.token });

  const tokenB = await h.bindings.createBindToken({ accountId: ACCOUNT_B, platform: "feishu" });
  const hijack = await h.bindings.bindFromInbound({
    platform: "feishu",
    externalUserId: "ou_shared",
    token: tokenB.token,
  });
  assert.equal(hijack.ok, false);
  assert.equal(hijack.code, "identity_already_bound");
  assert.equal((await h.bindings.resolveInbound({ platform: "feishu", externalUserId: "ou_shared" })).accountId, ACCOUNT_A);
});

test("AGT-129 unbound users are refused and unbinding takes effect immediately", async (t) => {
  const h = await startHarness(t);
  const fallbackCalls = [];
  const runner = createFeishuBindingRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    fallbackRunTurn: async (input) => {
      fallbackCalls.push(input);
      return { status: "succeeded", text: "group" };
    },
    publicOrigin: PUBLIC_ORIGIN,
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });

  const unbound = await runner.runTurn({ text: "hello-a", chatType: "p2p", senderOpenId: "ou_new" });
  assert.equal(unbound.status, "succeeded");
  assert.match(unbound.text, /绑定/);
  assert.equal(h.runtime.calls.length, 0, "an unbound private message must never reach the model");
  assert.equal((await h.conversation.listConversations({}, { accountId: ACCOUNT_A })).conversations.length, 0);

  const token = await h.bindings.createBindToken({ accountId: ACCOUNT_A, platform: "feishu" });
  const boundReply = await runner.runTurn({
    text: ` /bind ${token.token} `,
    chatType: "p2p",
    senderOpenId: "ou_new",
  });
  assert.equal(boundReply.text, BIND_REPLIES.success);
  assert.equal(h.runtime.calls.length, 0, "binding itself is not a model turn");

  const turn = await runner.runTurn({ text: "hello-a", chatType: "p2p", senderOpenId: "ou_new" });
  assert.equal(turn.status, "succeeded");
  assert.equal(turn.text, "answer-for-a");
  assert.equal(h.runtime.calls.length, 1);
  const listA = await h.conversation.listConversations({}, { accountId: ACCOUNT_A });
  assert.equal(listA.conversations.length, 1);
  const messages = await h.conversation.listMessages(
    listA.conversations[0].conversationId,
    {},
    { accountId: ACCOUNT_A },
  );
  assert.ok(messages.messages.some((message) => message.role === "user" && message.content === "hello-a"));
  assert.ok(messages.messages.some((message) => message.role === "assistant" && message.content === "answer-for-a"));

  await h.bindings.unbind({ accountId: ACCOUNT_A, platform: "feishu" });
  const afterUnbind = await runner.runTurn({ text: "hello-a", chatType: "p2p", senderOpenId: "ou_new" });
  assert.match(afterUnbind.text, /绑定/);
  assert.equal(h.runtime.calls.length, 1, "an unbound message after unbinding must not reach the model");
  assert.equal(fallbackCalls.length, 0);
});

test("AGT-129 two bound accounts never share a conversation or an answer", async (t) => {
  const h = await startHarness(t);
  const runner = createFeishuBindingRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });

  for (const [accountId, externalUserId] of [
    [ACCOUNT_A, "ou_a"],
    [ACCOUNT_B, "ou_b"],
  ]) {
    const token = await h.bindings.createBindToken({ accountId, platform: "feishu" });
    const result = await h.bindings.bindFromInbound({ platform: "feishu", externalUserId, token: token.token });
    assert.equal(result.ok, true);
  }

  const turnA = await runner.runTurn({ text: "hello-a", chatType: "p2p", senderOpenId: "ou_a" });
  const turnB = await runner.runTurn({ text: "hello-b", chatType: "p2p", senderOpenId: "ou_b" });
  assert.equal(turnA.text, "answer-for-a");
  assert.equal(turnB.text, "answer-for-b");
  assert.notEqual(turnA.conversationId, turnB.conversationId);

  await assertAccountIsolation(h, turnA, turnB, { accountA: ACCOUNT_A, accountB: ACCOUNT_B });

  const messagesB = await h.conversation.listMessages(turnB.conversationId, {}, { accountId: ACCOUNT_B });
  assert.equal(messagesB.messages.some((message) => message.content === "hello-a" || message.content === "answer-for-a"), false);
});

test("AGT-129 binding and its conversation survive a process restart", async (t) => {
  const h = await startHarness(t);
  const token = await h.bindings.createBindToken({ accountId: ACCOUNT_A, platform: "feishu" });
  await h.bindings.bindFromInbound({ platform: "feishu", externalUserId: "ou_restart", token: token.token });

  const runner = createFeishuBindingRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  const first = await runner.runTurn({ text: "hello-a", chatType: "p2p", senderOpenId: "ou_restart" });
  assert.equal(first.text, "answer-for-a");

  // A fresh process rebuilds every collaborator from the same state directory.
  const restarted = createImBindingService({ stateDir: h.stateDir, env: {}, now: h.now, tokenTtlMs: 600_000 });
  const resolved = await restarted.resolveInbound({ platform: "feishu", externalUserId: "ou_restart" });
  assert.equal(resolved.accountId, ACCOUNT_A);
  assert.equal(resolved.conversationId, first.conversationId);

  const askStore = createAskStore({ stateDir: h.stateDir, env: {}, now: h.now });
  const conversationStore = createConversationStore({ stateDir: h.stateDir, env: {}, now: h.now });
  const memoryStore = createMemoryStore({ stateDir: h.stateDir, env: {}, now: h.now });
  const ask = createAskService({ store: askStore, runtime: h.runtime, now: h.now, quota: false, logger: { warn() {} } });
  const conversation = createConversationService({ conversationStore, memoryStore, ask, now: h.now, logger: { warn() {} } });
  const restartedRunner = createFeishuBindingRunner({
    bindings: restarted,
    conversation,
    ask,
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  const second = await restartedRunner.runTurn({ text: "hello-a", chatType: "p2p", senderOpenId: "ou_restart" });
  assert.equal(second.conversationId, first.conversationId, "a restart continues the same account conversation");
});

function startApi(t, h) {
  return startImApi(t, h, {
    sessions: { sid_a: ACCOUNT_A, sid_b: ACCOUNT_B },
    publicOrigin: PUBLIC_ORIGIN,
  });
}

test("AGT-129 Web binding API is authenticated, account-scoped and unbound immediately", async (t) => {
  const h = await startHarness(t);
  const { request } = await startApi(t, h);

  const anonymous = await request("GET", "/v1/im/bindings");
  assert.equal(anonymous.status, 401);

  const empty = await request("GET", "/v1/im/bindings", { sid: "sid_a" });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.data.platforms[0].platform, "feishu");
  assert.equal(empty.body.data.platforms[0].status, "unbound");

  const withoutOrigin = await request("POST", "/v1/im/bindings/token", { sid: "sid_a", body: { platform: "feishu" } });
  assert.equal(withoutOrigin.status, 403, "a browser write requires the exact public Origin");

  const created = await request("POST", "/v1/im/bindings/token", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "feishu" },
  });
  assert.equal(created.status, 200);
  const token = created.body.data.token;
  assert.ok(token);
  assert.equal(JSON.stringify(empty.body).includes(token), false);

  const bound = await h.bindings.bindFromInbound({ platform: "feishu", externalUserId: "ou_web", token });
  assert.equal(bound.ok, true);

  const listed = await request("GET", "/v1/im/bindings", { sid: "sid_a" });
  assert.equal(listed.body.data.platforms[0].status, "bound");
  assert.equal(JSON.stringify(listed.body).includes(token), false);

  const otherAccount = await request("GET", "/v1/im/bindings", { sid: "sid_b" });
  assert.equal(otherAccount.body.data.platforms[0].status, "unbound");

  const removed = await request("DELETE", "/v1/im/bindings/feishu", { sid: "sid_a", origin: PUBLIC_ORIGIN });
  assert.equal(removed.status, 204);
  const after = await request("GET", "/v1/im/bindings", { sid: "sid_a" });
  assert.equal(after.body.data.platforms[0].status, "unbound");
  assert.equal(await h.bindings.resolveInbound({ platform: "feishu", externalUserId: "ou_web" }), null);

  const deferred = await request("POST", "/v1/im/bindings/token", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "qq" },
  });
  assert.equal(deferred.status, 400, "QQ uses the AGT-133 QR endpoint, not the Feishu token endpoint");
});
