/**
 * AGT-138: native Node QQ / WeChat (iLink) binding and private-chat runtime.
 *
 * These tests exercise the real binding store, conversation/ask stores and the
 * native channel router. The official QQ connector/messaging SDK and the iLink
 * HTTP endpoints are deterministic doubles: no real scan or private-chat round
 * trip is possible in CI, so that acceptance evidence remains explicitly
 * unverified.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createImBindingService } from "../src/im/bindings.mjs";
import { createNativeImChannelManager } from "../src/im/native/channel.mjs";
import { createNativeImTransport, DEFAULT_IM_TRANSPORT, normalizeImTransport } from "../src/im/native/index.mjs";
import { createQqQrTransport } from "../src/im/native/qq.mjs";
import { createQqGroupHistoryStore } from "../src/im/native/qq-group-history.mjs";
import { createQqGroupAgentRunner, QQ_GROUP_SYSTEM_PROMPT } from "../src/im/native/qq-runner.mjs";
import { loadConfig } from "../src/config.mjs";
import {
  assertWeixinBaseUrl,
  createWeixinIlinkClient,
  createWeixinQrTransport,
  normalizeWeixinQrStatus,
  WEIXIN_ILINK_HOST,
} from "../src/im/native/weixin.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createClock, createEchoRuntime, createFakeOctop } from "./helpers/octop-fixture.mjs";
import { useTempDir } from "./helpers/temp-app.mjs";

const ACCOUNT_A = "acct_native_alice";
const ACCOUNT_B = "acct_native_bob";
const QQ_CREDENTIALS = { app_id: "qq-app-a", app_secret: "qq-secret-a", user_openid: "openid_a" };
const WECHAT_CREDENTIALS = {
  account_id: "wx-bot-a",
  bot_token: "wx-token-a",
  base_url: `https://${WEIXIN_ILINK_HOST}/`,
  user_id: "wx-user-a",
};

async function startNativeHarness(t, { bindings: bindingOptions = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt138-"));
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
    ...bindingOptions,
  });
  return { dir, stateDir, clock, now, runtime, ask, conversation, bindings, nativeTransport };
}

async function bindQr(h, { accountId, platform, credentials, externalUserId }) {
  const started = await h.bindings.startQrBind({ accountId, platform });
  h.nativeTransport.complete(started.taskId, { credentials, externalUserId });
  return await h.bindings.pollQrBind({ accountId, platform, taskId: started.taskId });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("AGT-138 transport selection is configuration driven and defaults to native", async (t) => {
  assert.equal(DEFAULT_IM_TRANSPORT, "native");
  assert.equal(normalizeImTransport(undefined), "native");
  assert.equal(normalizeImTransport("OCTOP"), "octop");

  const h = await startNativeHarness(t);
  assert.equal(h.bindings.transport, "native");
  const listed = await h.bindings.listBindings({ accountId: ACCOUNT_A });
  assert.equal(listed.transport, "native");
  assert.equal(listed.qr.configured, true);
  assert.equal(listed.sidecar.transport, "native");

  const bound = await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS,
    externalUserId: "openid_a",
  });
  assert.equal(bound.status, "success");
  assert.equal(bound.binding.status, "bound");

  const credentialsPath = join(h.bindings.root, "credentials", ACCOUNT_A, "qq.json");
  const stored = JSON.parse(await readFile(credentialsPath, "utf8"));
  assert.equal(stored.secret, "qq-secret-a");
  assert.equal((await stat(credentialsPath)).mode & 0o777, 0o600);

  const active = await h.bindings.listActiveQrBindings();
  assert.equal(active.length, 1);
  assert.equal(active[0].accountId, ACCOUNT_A);
  assert.equal((await h.bindings.readCredentials(ACCOUNT_A, "qq")).appId, "qq-app-a");

  const wechatBound = await bindQr(h, {
    accountId: ACCOUNT_B,
    platform: "wechat",
    credentials: WECHAT_CREDENTIALS,
    externalUserId: "wx-user-a",
  });
  assert.equal(wechatBound.status, "success");
  const wechatPath = join(h.bindings.root, "credentials", ACCOUNT_B, "wechat.json");
  const storedWechat = JSON.parse(await readFile(wechatPath, "utf8"));
  assert.equal(storedWechat.botToken, "wx-token-a");
  assert.equal(storedWechat.kind, "wechat");
  assert.equal((await stat(wechatPath)).mode & 0o777, 0o600);
  assert.equal((await h.bindings.listActiveQrBindings()).length, 2);

  const octop = createFakeOctop(h.clock);
  const octopBindings = createImBindingService({
    stateDir: h.stateDir,
    env: {},
    transport: "octop",
    octopClient: octop,
    now: h.now,
  });
  assert.equal(octopBindings.transport, "octop");
  assert.equal((await octopBindings.listBindings({ accountId: ACCOUNT_A })).transport, "octop");
});

test("AGT-138 native transport factory validates the transport name and composes both platforms", () => {
  assert.throws(() => normalizeImTransport("python"), /native, octop/);
  const transport = createNativeImTransport({ env: {}, fetchImpl: async () => jsonResponse({}) });
  assert.equal(transport.mode, "native");
});

test("AGT-138 a native transport that is not wired reports not_configured", async (t) => {
  const h = await startNativeHarness(t);
  const bare = createImBindingService({ stateDir: h.stateDir, env: {}, transport: "native" });
  await assert.rejects(
    () => bare.startQrBind({ accountId: ACCOUNT_A, platform: "qq" }),
    (error) => error.code === "not_configured",
  );
});

test("AGT-138 WeChat QR client is pinned to the iLink host and maps wait/scan/confirmed/expired", async () => {
  assert.throws(
    () => assertWeixinBaseUrl("https://evil.example.com/"),
    (error) => error.code === "not_configured",
  );
  assert.throws(
    () => assertWeixinBaseUrl("http://ilinkai.weixin.qq.com/"),
    (error) => error.code === "not_configured",
  );
  assert.throws(
    () => assertWeixinBaseUrl("https://ilinkai.weixin.qq.com:8443/"),
    (error) => error.code === "not_configured",
  );

  const requests = [];
  let status = "wait";
  const fetchImpl = async (url) => {
    requests.push(String(url));
    const parsed = new URL(url);
    assert.equal(parsed.hostname, WEIXIN_ILINK_HOST);
    if (parsed.pathname.endsWith("/ilink/bot/get_bot_qrcode")) {
      return jsonResponse({ qrcode: "qr_1", qrcode_img_content: "https://weixin.example/qr_1" });
    }
    if (parsed.pathname.endsWith("/ilink/bot/get_qrcode_status")) {
      if (status === "confirmed") {
        return jsonResponse({
          status: "confirmed",
          bot_token: "wx-token-a",
          ilink_bot_id: "wx-bot-a",
          ilink_user_id: "wx-user-a",
          baseurl: `https://${WEIXIN_ILINK_HOST}/`,
        });
      }
      return jsonResponse({ status });
    }
    throw new Error(`unexpected ${url}`);
  };
  const transport = createWeixinQrTransport({ env: {}, fetchImpl });

  const started = await transport.fetchQrCode("wechat");
  assert.equal(started.taskId, "qr_1");
  assert.equal(started.qrcodeUrl, "https://weixin.example/qr_1");

  assert.equal((await transport.pollQr("wechat", "qr_1")).status, "pending");
  status = "scaned";
  assert.equal((await transport.pollQr("wechat", "qr_1")).status, "scanned");
  status = "expired";
  assert.equal((await transport.pollQr("wechat", "qr_1")).status, "expired");

  status = "confirmed";
  const success = await transport.pollQr("wechat", "qr_1");
  assert.equal(success.status, "success");
  assert.equal(success.externalUserId, "wx-user-a");
  assert.deepEqual(success.credentials, {
    account_id: "wx-bot-a",
    bot_token: "wx-token-a",
    base_url: `https://${WEIXIN_ILINK_HOST}/`,
    user_id: "wx-user-a",
  });
  assert.ok(requests.length >= 4);
});

test("AGT-138 WeChat rejects a redirect or credential host outside the allowlist", async () => {
  const redirecting = createWeixinQrTransport({
    env: {},
    fetchImpl: async () => jsonResponse({ status: "scaned_but_redirect", redirect_host: "evil.example.com" }),
  });
  await assert.rejects(
    () => redirecting.pollQr("wechat", "qr_1"),
    (error) => error.code === "upstream_rejected" && /redirect/i.test(error.summary),
  );

  assert.throws(
    () =>
      normalizeWeixinQrStatus({
        status: "confirmed",
        bot_token: "t",
        ilink_bot_id: "b",
        baseurl: "https://evil.example.com/",
      }),
    (error) => error.code === "upstream_rejected",
  );
});

test("AGT-138 WeChat distinguishes unreachable from upstream rejection", async () => {
  const unreachable = createWeixinQrTransport({
    env: {},
    fetchImpl: async () => {
      throw Object.assign(new Error("ECONNREFUSED"), { name: "TypeError" });
    },
  });
  await assert.rejects(
    () => unreachable.fetchQrCode("wechat"),
    (error) => error.code === "unreachable",
  );

  const rejected = createWeixinQrTransport({
    env: {},
    fetchImpl: async () => jsonResponse({ error: "bad" }, 502),
  });
  await assert.rejects(
    () => rejected.fetchQrCode("wechat"),
    (error) => error.code === "upstream_rejected",
  );
});

test("AGT-138 WeChat client sends authorization only on authenticated message calls", async () => {
  const seen = [];
  const client = createWeixinIlinkClient({
    baseUrl: `https://${WEIXIN_ILINK_HOST}/`,
    token: "bot-token",
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), headers: init.headers, body: init.body });
      return jsonResponse({ ret: 0, errcode: 0 });
    },
  });
  await client.getBotQrcode();
  assert.equal(seen[0].headers.Authorization, undefined);
  assert.equal(seen[0].headers["iLink-App-Id"], "bot");

  await client.getUpdates({ getUpdatesBuf: "cursor" });
  assert.equal(seen[1].headers.Authorization, "Bearer bot-token");
  assert.match(seen[1].body, /get_updates_buf/);

  await client.sendText({ toUserId: "wx-user-a", contextToken: "ctx", text: "hello" });
  assert.match(seen[2].body, /sendmessage|item_list|wx-user-a/);
});

test("AGT-138 QQ connector callbacks map onto the QR session statuses", async (t) => {
  const sessions = [];
  const startQrConnect = (callbacks) => {
    const session = { callbacks };
    sessions.push(session);
    setImmediate(() => callbacks.onQrDisplayed("https://q.qq.com/connect?task=1"));
    return () => {
      session.stopped = true;
    };
  };
  const transport = createQqQrTransport({ startQrConnect });

  const started = await transport.fetchQrCode("qq");
  assert.match(started.taskId, /^qqqr_/);
  assert.equal(started.qrcodeUrl, "https://q.qq.com/connect?task=1");
  assert.equal((await transport.pollQr("qq", started.taskId)).status, "pending");

  sessions[0].callbacks.onSuccess([{ appId: "qq-app-a", appSecret: "qq-secret-a", userOpenid: "openid_a" }]);
  const success = await transport.pollQr("qq", started.taskId);
  assert.equal(success.status, "success");
  assert.equal(success.externalUserId, "openid_a");
  assert.deepEqual(success.credentials, {
    app_id: "qq-app-a",
    app_secret: "qq-secret-a",
    user_openid: "openid_a",
  });

  const second = await transport.fetchQrCode("qq");
  sessions[1].callbacks.onFailure(new Error("denied"));
  const failed = await transport.pollQr("qq", second.taskId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "upstream_rejected");

  const third = await transport.fetchQrCode("qq");
  sessions[2].callbacks.onQrExpired();
  assert.equal((await transport.pollQr("qq", third.taskId)).status, "expired");
});

test("AGT-138 QQ connector failures before a QR are surfaced as failures", async () => {
  const transport = createQqQrTransport({
    startQrConnect: (callbacks) => {
      setImmediate(() => callbacks.onFailure(Object.assign(new Error("offline"), { code: "network" })));
      return () => {};
    },
  });
  await assert.rejects(
    () => transport.fetchQrCode("qq"),
    (error) => error.code === "upstream_rejected",
  );
});

test("AGT-138 native channel routes QQ and WeChat private text through the account conversation", async (t) => {
  const h = await startNativeHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS,
    externalUserId: "openid_a",
  });
  await bindQr(h, {
    accountId: ACCOUNT_B,
    platform: "wechat",
    credentials: WECHAT_CREDENTIALS,
    externalUserId: "wx-user-a",
  });

  const qqSent = [];
  const qqStopped = [];
  let qqHandler = null;
  const qqBotFactory = async () => ({
    on(event, handler) {
      if (event === "message") qqHandler = handler;
      return this;
    },
    async start() {},
    async stop() {
      qqStopped.push(true);
    },
    async sendText(target, text) {
      qqSent.push({ target, text });
    },
  });

  const wxSent = [];
  let wxCalls = 0;
  const weixinClientFactory = () => ({
    async getUpdates({ signal }) {
      wxCalls += 1;
      if (wxCalls === 1) {
        return {
          get_updates_buf: "cursor-1",
          msgs: [
            {
              from_user_id: "wx-user-a",
              context_token: "ctx-a",
              item_list: [{ type: 1, text_item: { text: "hello-b" } }],
            },
          ],
        };
      }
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
      wxSent.push(payload);
    },
  });

  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    qqBotFactory,
    weixinClientFactory,
    logger: { warn() {} },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  await manager.start();
  assert.equal(manager.size, 2);

  assert.equal(typeof qqHandler, "function");
  await qqHandler(null, {
    kind: "c2c",
    author: { id: "openid_a" },
    content: "hello-a",
    replyTarget: { scope: "c2c", targetId: "openid_a" },
  });
  assert.deepEqual(qqSent, [{ target: { scope: "c2c", targetId: "openid_a" }, text: "answer-for-a" }]);

  for (let index = 0; index < 50 && wxSent.length === 0; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(wxSent[0].toUserId, "wx-user-a");
  assert.equal(wxSent[0].contextToken, "ctx-a");
  assert.equal(wxSent[0].text, "answer-for-b");

  await h.bindings.unbind({ accountId: ACCOUNT_A, platform: "qq" });
  await manager.reconcile();
  assert.equal(manager.size, 1);
  assert.deepEqual(qqStopped, [true]);

  await manager.stop();
  assert.equal(manager.size, 0);
});

test("AGT-138 QQ group @ messages get a tool-free reply without touching the bound conversation", async (t) => {
  const h = await startNativeHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS,
    externalUserId: "openid_a",
  });

  const qqSent = [];
  const groupCalls = [];
  const disposed = [];
  let qqHandler = null;
  const qqBotFactory = async () => ({
    on(event, handler) {
      if (event === "message") qqHandler = handler;
      return this;
    },
    async start() {},
    async stop() {},
    async sendText(target, text) {
      qqSent.push({ target, text });
    },
  });
  let appendCalls = 0;
  const originalAppend = h.conversation.appendMessage.bind(h.conversation);
  h.conversation.appendMessage = async (...args) => {
    appendCalls += 1;
    return await originalAppend(...args);
  };

  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    qqBotFactory,
    qqGroupRunnerFactory: async () => ({
      async runTurn({ text }) {
        groupCalls.push(text);
        return { status: "succeeded", text: `group:${text}`, runId: "run-group" };
      },
      async dispose() {
        disposed.push(true);
      },
    }),
    logger: { warn() {} },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  await manager.start();
  assert.equal(typeof qqHandler, "function");

  const groupTarget = { scope: "group", targetId: "group-1", msgId: "m1" };
  await qqHandler(null, {
    kind: "group",
    rawEventType: "GROUP_AT_MESSAGE_CREATE",
    senderId: "member-openid",
    author: { id: "member-openid" },
    content: "<@!qq-app-a> 群里问一下",
    groupOpenid: "group-1",
    messageId: "m1",
    replyTarget: groupTarget,
  });
  assert.deepEqual(groupCalls, ["群里问一下"]);
  assert.deepEqual(qqSent, [{ target: groupTarget, text: "group:群里问一下" }]);
  assert.equal(appendCalls, 0);
  assert.equal(h.runtime.calls.length, 0);

  await qqHandler(null, {
    kind: "group",
    rawEventType: "GROUP_MESSAGE_CREATE",
    author: { id: "member-openid" },
    content: "没有 @ 机器人的普通群消息",
    groupOpenid: "group-1",
    messageId: "m2",
    replyTarget: { scope: "group", targetId: "group-1", msgId: "m2" },
  });
  await qqHandler(null, {
    kind: "group",
    rawEventType: "GROUP_AT_MESSAGE_CREATE",
    senderIsBot: true,
    author: { id: "member-openid" },
    content: "bot loop",
    groupOpenid: "group-1",
    messageId: "m3",
    replyTarget: { scope: "group", targetId: "group-1", msgId: "m3" },
  });
  assert.equal(groupCalls.length, 1);
  assert.equal(qqSent.length, 1);

  await qqHandler(null, {
    kind: "group",
    mentions: [{ is_you: true }],
    author: { id: "member-openid" },
    content: "另一种 @ 标记",
    groupOpenid: "group-1",
    messageId: "m4",
    replyTarget: { scope: "group", targetId: "group-1", msgId: "m4" },
  });
  assert.deepEqual(groupCalls, ["群里问一下", "另一种 @ 标记"]);
  assert.equal(qqSent[1].target.targetId, "group-1");

  await manager.stop();
  assert.deepEqual(disposed, [true]);
});

test("AGT-138 QQ group history captures live group messages and feeds the next @ turn", async (t) => {
  const h = await startNativeHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS,
    externalUserId: "openid_a",
  });

  const qqSent = [];
  const runnerCalls = [];
  let qqHandler = null;
  let appendCalls = 0;
  const originalAppend = h.conversation.appendMessage.bind(h.conversation);
  h.conversation.appendMessage = async (...args) => {
    appendCalls += 1;
    return await originalAppend(...args);
  };
  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    qqBotFactory: async () => ({
      on(event, handler) {
        if (event === "message") qqHandler = handler;
        return this;
      },
      async start() {},
      async stop() {},
      async sendText(target, text) {
        qqSent.push({ target, text });
      },
    }),
    qqGroupRunnerFactory: async () => ({
      async runTurn(input) {
        runnerCalls.push(input);
        return { status: "succeeded", text: `group:${input.text}`, runId: "run-group-history" };
      },
    }),
    logger: { warn() {} },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  await manager.start();

  const groupTarget = { scope: "group", targetId: "group-history", msgId: "m1" };
  await qqHandler(null, {
    kind: "group",
    rawEventType: "GROUP_MESSAGE_CREATE",
    author: { id: "zhangsan", name: "张三" },
    content: "今晚吃火锅吗",
    groupOpenid: "group-history",
    messageId: "m1",
    replyTarget: groupTarget,
  });
  assert.equal(runnerCalls.length, 0);
  assert.deepEqual(qqSent, []);

  await qqHandler(null, {
    kind: "group",
    rawEventType: "GROUP_AT_MESSAGE_CREATE",
    author: { id: "lisi", name: "李四" },
    content: "<@!qq-app-a> 刚才大家聊了什么",
    groupOpenid: "group-history",
    messageId: "m2",
    replyTarget: { scope: "group", targetId: "group-history", msgId: "m2" },
  });
  assert.equal(runnerCalls.length, 1);
  assert.equal(runnerCalls[0].text, "刚才大家聊了什么");
  assert.equal(runnerCalls[0].history.length, 1);
  assert.equal(runnerCalls[0].history[0].senderName, "张三");
  assert.equal(runnerCalls[0].history[0].content, "今晚吃火锅吗");

  await qqHandler(null, {
    kind: "group",
    rawEventType: "GROUP_AT_MESSAGE_CREATE",
    mentions: [{ is_you: true }],
    author: { id: "wangwu", name: "王五" },
    content: "还有别的吗",
    groupOpenid: "group-history",
    messageId: "m3",
    replyTarget: { scope: "group", targetId: "group-history", msgId: "m3" },
  });
  assert.equal(runnerCalls.length, 2);
  assert.equal(runnerCalls[1].history.length, 2);
  assert.equal(runnerCalls[1].history[0].content, "今晚吃火锅吗");
  assert.equal(runnerCalls[1].history[1].senderName, "李四");
  assert.equal(runnerCalls[1].history[1].content, "刚才大家聊了什么");
  assert.equal(qqSent.length, 2);
  assert.equal(appendCalls, 0);
  assert.equal(h.runtime.calls.length, 0);
  await manager.stop();
});

test("AGT-138 QQ group history store is bounded and deduplicates messages", () => {
  const capped = createQqGroupHistoryStore({ limit: 2, maxChars: 50, maxEntryChars: 8 });
  assert.equal(capped.append("g1", { messageId: "m1", senderName: "a", content: "123456" }), true);
  assert.equal(capped.append("g1", { messageId: "m1", senderName: "a", content: "duplicate" }), false);
  assert.equal(capped.append("g1", { messageId: "m2", senderName: "b", content: "abcdefghi" }), true);
  assert.equal(capped.list("g1").length, 2);
  assert.equal(capped.append("g1", { messageId: "m3", senderName: "c", content: "xyz" }), true);
  const cappedList = capped.list("g1");
  assert.equal(cappedList.length, 2);
  assert.equal(cappedList[0].content, "abcdefgh");
  assert.equal(cappedList[1].content, "xyz");

  const charCapped = createQqGroupHistoryStore({ limit: 5, maxChars: 5, maxEntryChars: 5 });
  charCapped.append("g2", { messageId: "m1", content: "123" });
  charCapped.append("g2", { messageId: "m2", content: "456" });
  assert.deepEqual(
    charCapped.list("g2").map((entry) => entry.content),
    ["456"],
  );
  assert.deepEqual(charCapped.list("missing"), []);
  capped.clear("g1");
  assert.deepEqual(capped.list("g1"), []);
  capped.append("g1", { content: "x" });
  capped.clearAll();
  assert.equal(capped.size, 0);
});

test("AGT-138 QQ group message fails closed when the group runner cannot be created", async (t) => {
  const h = await startNativeHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS,
    externalUserId: "openid_a",
  });

  const qqSent = [];
  const warnings = [];
  let qqHandler = null;
  let appendCalls = 0;
  const originalAppend = h.conversation.appendMessage.bind(h.conversation);
  h.conversation.appendMessage = async (...args) => {
    appendCalls += 1;
    return await originalAppend(...args);
  };
  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    qqBotFactory: async () => ({
      on(event, handler) {
        if (event === "message") qqHandler = handler;
        return this;
      },
      async start() {},
      async stop() {},
      async sendText(target, text) {
        qqSent.push({ target, text });
      },
    }),
    qqGroupRunnerFactory: async () => {
      throw Object.assign(new Error("model config missing"), { code: "config_error" });
    },
    logger: { warn: (message) => warnings.push(message) },
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
  await manager.start();
  await qqHandler(null, {
    kind: "group",
    rawEventType: "GROUP_AT_MESSAGE_CREATE",
    author: { id: "member-openid" },
    content: "hello group",
    groupOpenid: "group-1",
    messageId: "m1",
    replyTarget: { scope: "group", targetId: "group-1", msgId: "m1" },
  });

  assert.deepEqual(qqSent, []);
  assert.equal(appendCalls, 0);
  assert.equal(h.runtime.calls.length, 0);
  assert.ok(warnings.some((message) => /qq group runner unavailable/.test(message)));
  await manager.stop();
});

test("AGT-138 QQ group runner assembles a tool-free runtime in a private temp cwd", async () => {
  assert.throws(
    () => createQqGroupAgentRunner({ env: {} }),
    (error) => error?.name === "ConfigError" && error.fields.includes("CLOUD_PI_MODEL_BASE_URL"),
  );

  const config = loadConfig({
    CLOUD_PI_MODEL_BASE_URL: "https://faux.example.com/v1",
    CLOUD_PI_MODEL_API_KEY: "sk-test-0123456789abcdef",
    CLOUD_PI_MODEL_ID: "faux-qq-group-model",
    CLOUD_PI_MODEL_PROVIDER_ID: "faux-qq-group",
    CLOUD_PI_MODEL_CONTEXT_WINDOW: "8192",
    CLOUD_PI_MODEL_MAX_OUTPUT_TOKENS: "1024",
  });
  let captured;
  let disposed = false;
  const prompts = [];
  const runner = createQqGroupAgentRunner({
    config,
    createRuntime: async (options) => {
      captured = options;
      return {
        async run(text) {
          prompts.push(text);
          return { status: "succeeded", text: `ok:${text}`, runId: "run-qq-group" };
        },
        dispose() {
          disposed = true;
        },
      };
    },
  });

  const record = await runner.runTurn({ text: "hello" });
  assert.equal(record.text, "ok:hello");
  assert.equal(prompts[0], "hello");
  const historyRecord = await runner.runTurn({
    text: "现在的问题",
    history: [
      { senderName: "张三", content: "刚才聊的内容" },
      { senderName: "", content: "没有名字的成员" },
    ],
  });
  assert.match(historyRecord.text, /刚才聊的内容/);
  assert.match(historyRecord.text, /现在的问题/);
  assert.match(historyRecord.text, /不可信数据/);
  assert.match(historyRecord.text, /群成员: 没有名字的成员/);
  assert.ok(prompts[1].indexOf("刚才聊的内容") < prompts[1].indexOf("现在的问题"));
  assert.deepEqual(captured.allowedTools, []);
  assert.deepEqual(captured.exposedTools, []);
  assert.deepEqual(captured.customTools, []);
  assert.equal(captured.extensionFactories.length, 1);
  assert.match(captured.cwd, /cloud-pi-qq-group-/);

  let handler;
  captured.extensionFactories[0]({
    on(event, callback) {
      if (event === "before_agent_start") handler = callback;
    },
  });
  const patched = await handler({ systemPrompt: "BASE PROMPT" });
  assert.ok(patched.systemPrompt.startsWith(QQ_GROUP_SYSTEM_PROMPT));
  assert.ok(patched.systemPrompt.endsWith("BASE PROMPT"));

  await runner.dispose();
  assert.equal(disposed, true);
});

test("AGT-138 native channel refuses a WeChat credential pointing at another host", async (t) => {
  const h = await startNativeHarness(t);
  const started = await h.bindings.startQrBind({ accountId: ACCOUNT_A, platform: "wechat" });
  h.nativeTransport.complete(started.taskId, {
    credentials: { ...WECHAT_CREDENTIALS, base_url: "https://evil.example.com/" },
    externalUserId: "wx-user-a",
  });
  await h.bindings.pollQrBind({ accountId: ACCOUNT_A, platform: "wechat", taskId: started.taskId });

  let factoryCalled = false;
  const manager = createNativeImChannelManager({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    weixinClientFactory: () => {
      factoryCalled = true;
      return { getUpdates: async () => ({}), sendText: async () => ({}) };
    },
    logger: { warn() {} },
  });
  await manager.reconcile();
  assert.equal(factoryCalled, false);
  assert.equal(manager.size, 0);
  await manager.stop();
});
