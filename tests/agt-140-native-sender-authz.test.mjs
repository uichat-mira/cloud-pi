import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createImBindingService } from "../src/im/bindings.mjs";
import { createNativeImChannelManager } from "../src/im/native/channel.mjs";
import { WEIXIN_ILINK_HOST } from "../src/im/native/weixin.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createClock, createEchoRuntime, createFakeOctop } from "./helpers/octop-fixture.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const ACCOUNT_A = "acct_native_alice";
const ACCOUNT_B = "acct_native_bob";
const QQ_CREDENTIALS = { app_id: "qq-app-a", app_secret: "qq-secret-a", user_openid: "openid_a" };
const WECHAT_CREDENTIALS = {
  account_id: "wx-bot-a",
  bot_token: "wx-token-a",
  base_url: `https://${WEIXIN_ILINK_HOST}/`,
  user_id: "wx-user-a",
};

async function startNativeHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt140-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const clock = createClock();
  const now = () => clock.now();
  const runtime = createEchoRuntime();
  const askStore = createAskStore({ stateDir, env: {}, now });
  const conversationStore = createConversationStore({ stateDir, env: {}, now });
  const memoryStore = createMemoryStore({ stateDir, env: {}, now });
  const ask = createAskService({ store: askStore, runtime, now, quota: false, logger: { warn() {} } });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask,
    now,
    logger: { warn() {} },
  });
  const nativeTransport = createFakeOctop(clock);
  const bindings = createImBindingService({
    stateDir,
    env: {},
    now,
    transport: "native",
    nativeTransport,
    publicOrigin: "https://pi.example.test",
  });
  return { dir, stateDir, clock, now, runtime, ask, conversation, bindings, nativeTransport };
}

function spyServices(h) {
  const conversationCalls = [];
  const conversation = {
    ...h.conversation,
    async getConversation(...args) {
      conversationCalls.push("get");
      return h.conversation.getConversation(...args);
    },
    async createConversation(...args) {
      conversationCalls.push("create");
      return h.conversation.createConversation(...args);
    },
    async appendMessage(...args) {
      conversationCalls.push("append");
      return h.conversation.appendMessage(...args);
    },
  };
  const askCalls = [];
  const ask = {
    ...h.ask,
    async get(...args) {
      askCalls.push("get");
      return h.ask.get(...args);
    },
    async cancel(...args) {
      askCalls.push("cancel");
      return h.ask.cancel(...args);
    },
  };
  return { conversation, ask, conversationCalls, askCalls };
}

async function bindQr(h, { accountId, platform, credentials, externalUserId }) {
  const started = await h.bindings.startQrBind({ accountId, platform });
  h.nativeTransport.complete(started.taskId, { credentials, externalUserId });
  return await h.bindings.pollQrBind({ accountId, platform, taskId: started.taskId });
}

function createQqBotFactory() {
  const sent = [];
  const state = { handler: null };
  const factory = async () => ({
    on(event, handler) {
      if (event === "message") state.handler = handler;
      return this;
    },
    async start() {},
    async stop() {},
    async sendText(target, text) {
      sent.push({ target, text });
    },
  });
  return { factory, sent, state };
}

function createWeixinClientFactory() {
  const sent = [];
  const state = { calls: 0, resolveProcessed: null };
  const processed = new Promise((resolve) => {
    state.resolveProcessed = resolve;
  });
  const factory = (_input) => ({
    async getUpdates({ signal }) {
      state.calls += 1;
      if (state.calls === 1) {
        return state.firstResponse;
      }
      state.resolveProcessed();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      throw Object.assign(new Error("stopped"), { code: "unreachable" });
    },
    async sendText(payload) {
      sent.push(payload);
    },
  });
  return { factory, sent, state, processed };
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("timed out waiting for condition");
}

test("AGT-140 QQ inbound from a foreign or missing sender is dropped without side effects", async (t) => {
  const h = await startNativeHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS,
    externalUserId: "openid_a",
  });

  const services = spyServices(h);
  const qq = createQqBotFactory();
  const warnings = [];
  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: services.conversation,
    ask: services.ask,
    qqBotFactory: qq.factory,
    logger: { warn(message) { warnings.push(message); } },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  addCleanupStop(t, () => manager.stop());
  await manager.start();
  assert.equal(typeof qq.state.handler, "function");

  await qq.state.handler(null, {
    kind: "c2c",
    author: { id: "qq-intruder" },
    content: "hello-a",
    replyTarget: { scope: "c2c", targetId: "qq-intruder" },
  });
  await qq.state.handler(null, {
    kind: "c2c",
    senderId: "qq-intruder",
    content: "hello-a",
    replyTarget: { scope: "c2c", targetId: "qq-intruder" },
  });
  await qq.state.handler(null, {
    kind: "c2c",
    content: "hello-a",
    replyTarget: { scope: "c2c", targetId: "qq-intruder" },
  });

  assert.deepEqual(qq.sent, []);
  assert.deepEqual(services.conversationCalls, []);
  assert.deepEqual(services.askCalls, []);
  assert.equal(h.runtime.calls.length, 0);
  assert.ok(warnings.some((message) => /sender_mismatch/.test(message)));
  assert.ok(warnings.every((message) => !message.includes("qq-intruder")));
});

test("AGT-140 QQ inbound from the bound sender still runs and replies", async (t) => {
  const h = await startNativeHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS,
    externalUserId: "openid_a",
  });

  const services = spyServices(h);
  const qq = createQqBotFactory();
  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: services.conversation,
    ask: services.ask,
    qqBotFactory: qq.factory,
    logger: { warn() {} },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  addCleanupStop(t, () => manager.stop());
  await manager.start();

  await qq.state.handler(null, {
    kind: "c2c",
    author: { id: "openid_a" },
    content: "hello-a",
    replyTarget: { scope: "c2c", targetId: "openid_a" },
  });
  await qq.state.handler(null, {
    kind: "c2c",
    senderId: "openid_a",
    content: "hello-a",
    replyTarget: { scope: "c2c", targetId: "openid_a" },
  });

  assert.equal(h.runtime.calls.length, 2);
  assert.ok(services.conversationCalls.includes("append"));
  assert.ok(services.askCalls.includes("get"));
  assert.deepEqual(
    qq.sent.map((entry) => entry.target),
    [
      { scope: "c2c", targetId: "openid_a" },
      { scope: "c2c", targetId: "openid_a" },
    ],
  );
  assert.ok(qq.sent.every((entry) => entry.text === "answer-for-a"));
});

test("AGT-140 WeChat inbound from a foreign or missing sender is dropped without side effects", async (t) => {
  const h = await startNativeHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_B,
    platform: "wechat",
    credentials: WECHAT_CREDENTIALS,
    externalUserId: "wx-user-a",
  });

  const services = spyServices(h);
  const wx = createWeixinClientFactory();
  wx.state.firstResponse = {
    get_updates_buf: "cursor-1",
    msgs: [
      {
        from_user_id: "wx-intruder",
        context_token: "ctx-x",
        item_list: [{ type: 1, text_item: { text: "hello-b" } }],
      },
      {
        context_token: "ctx-y",
        item_list: [{ type: 1, text_item: { text: "hello-b" } }],
      },
    ],
  };
  const warnings = [];
  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: services.conversation,
    ask: services.ask,
    weixinClientFactory: wx.factory,
    logger: { warn(message) { warnings.push(message); } },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  addCleanupStop(t, () => manager.stop());
  await manager.start();
  await wx.processed;

  assert.deepEqual(wx.sent, []);
  assert.deepEqual(services.conversationCalls, []);
  assert.deepEqual(services.askCalls, []);
  assert.equal(h.runtime.calls.length, 0);
  assert.ok(warnings.some((message) => /sender_mismatch/.test(message)));
  assert.ok(warnings.every((message) => !message.includes("wx-intruder")));
});

test("AGT-140 WeChat inbound from the bound sender still runs and replies", async (t) => {
  const h = await startNativeHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_B,
    platform: "wechat",
    credentials: WECHAT_CREDENTIALS,
    externalUserId: "wx-user-a",
  });

  const services = spyServices(h);
  const wx = createWeixinClientFactory();
  wx.state.firstResponse = {
    get_updates_buf: "cursor-1",
    msgs: [
      {
        from_user_id: "wx-user-a",
        context_token: "ctx-a",
        item_list: [{ type: 1, text_item: { text: "hello-b" } }],
      },
    ],
  };
  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: services.conversation,
    ask: services.ask,
    weixinClientFactory: wx.factory,
    logger: { warn() {} },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  addCleanupStop(t, () => manager.stop());
  await manager.start();
  await waitFor(() => wx.sent.length > 0);

  assert.equal(h.runtime.calls.length, 1);
  assert.ok(services.conversationCalls.includes("append"));
  assert.equal(wx.sent[0].toUserId, "wx-user-a");
  assert.equal(wx.sent[0].contextToken, "ctx-a");
  assert.equal(wx.sent[0].text, "answer-for-b");
});

test("AGT-140 a binding without a usable externalUserId fails closed on both platforms", async (t) => {
  const h = await startNativeHarness(t);
  const services = spyServices(h);
  let touchCalls = 0;
  const bindings = {
    async listActiveQrBindings() {
      return [
        { accountId: ACCOUNT_A, platform: "qq", status: "active" },
        { accountId: ACCOUNT_B, platform: "wechat", status: "active" },
      ];
    },
    async readCredentials(accountId, platform) {
      return platform === "qq"
        ? { kind: "qq", appId: "qq-app-a", secret: "qq-secret-a" }
        : {
            kind: "wechat",
            accountId: "wx-bot-a",
            botToken: "wx-token-a",
            baseUrl: `https://${WEIXIN_ILINK_HOST}/`,
          };
    },
    async touchInbound() {
      touchCalls += 1;
      return null;
    },
  };

  const qq = createQqBotFactory();
  const wx = createWeixinClientFactory();
  wx.state.firstResponse = {
    get_updates_buf: "cursor-1",
    msgs: [
      {
        from_user_id: "wx-user-a",
        context_token: "ctx-a",
        item_list: [{ type: 1, text_item: { text: "hello-b" } }],
      },
    ],
  };
  const manager = createNativeImChannelManager({
    bindings,
    conversation: services.conversation,
    ask: services.ask,
    qqBotFactory: qq.factory,
    weixinClientFactory: wx.factory,
    logger: { warn() {} },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  addCleanupStop(t, () => manager.stop());
  await manager.start();
  assert.equal(manager.size, 2);
  assert.equal(typeof qq.state.handler, "function");

  await qq.state.handler(null, {
    kind: "c2c",
    author: { id: "openid_a" },
    content: "hello-a",
    replyTarget: { scope: "c2c", targetId: "openid_a" },
  });
  await wx.processed;

  assert.deepEqual(qq.sent, []);
  assert.deepEqual(wx.sent, []);
  assert.deepEqual(services.conversationCalls, []);
  assert.deepEqual(services.askCalls, []);
  assert.equal(touchCalls, 0);
  assert.equal(h.runtime.calls.length, 0);
});
