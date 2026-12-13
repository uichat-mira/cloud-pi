/**
 * AGT-133: QQ / WeChat (iLink) QR binding through the octop-gateway sidecar.
 *
 * The real binding store, conversation/ask stores, loopback management API and
 * loopback inbound bridge are exercised. Only the Python sidecar and the model
 * runtime are deterministic doubles: no real QQ/WeChat credentials exist here,
 * so a live scan and private-chat round trip remain explicitly unverified.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createManagementApi } from "../src/api/server.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createImBindingService } from "../src/im/bindings.mjs";
import { createOctopBindingRunner } from "../src/im/octop-binding.mjs";
import { createOctopBridgeServer } from "../src/im/octop-bridge.mjs";
import { createOctopClient, signOctopRequest, verifyOctopRequest } from "../src/im/octop-client.mjs";

const ACCOUNT_A = "acct_qr_alice";
const ACCOUNT_B = "acct_qr_bob";
const PUBLIC_ORIGIN = "https://pi.6260381.xyz";
const BRIDGE_SECRET = "local-bridge-secret-0123456789";

function createClock(iso = "2026-12-13T02:00:00.000Z") {
  let value = Date.parse(iso);
  return {
    now: () => new Date(value),
    advance(ms) {
      value += ms;
    },
  };
}

function createEchoRuntime() {
  const calls = [];
  return {
    calls,
    model: { providerId: "fake", modelId: "fake-model" },
    async run(prompt, { onEvent } = {}) {
      calls.push(prompt);
      const text = prompt.includes("hello-b") ? "answer-for-b" : prompt.includes("hello-a") ? "answer-for-a" : "answer";
      onEvent?.({ type: "text_delta", delta: text });
      return {
        status: "succeeded",
        text,
        stopReason: "stop",
        durationMs: 1,
        usage: { input: 10, output: text.length },
      };
    },
  };
}

function createFakeOctop(now) {
  const tasks = new Map();
  const disconnects = [];
  let sequence = 0;
  return {
    tasks,
    disconnects,
    async fetchQrCode(platform) {
      sequence += 1;
      const taskId = `task_${platform}_${sequence}`;
      tasks.set(taskId, { platform, status: "pending", scanned: false });
      return {
        platform,
        taskId,
        qrcodeUrl: `https://qr.example.test/${taskId}`,
        qrcodeImageUrl: `https://qr.example.test/${taskId}.png`,
      };
    },
    async pollQr(platform, taskId) {
      const task = tasks.get(taskId);
      if (!task || task.platform !== platform) {
        throw Object.assign(new Error("unknown task"), { code: "sidecar_error" });
      }
      if (task.status === "success") {
        return {
          platform,
          status: "success",
          externalUserId: task.externalUserId,
          credentials: task.credentials,
        };
      }
      if (task.status === "expired") return { platform, status: "expired" };
      return { platform, status: task.scanned ? "scanned" : "pending" };
    },
    async disconnect(platform) {
      disconnects.push(platform);
      return { disconnected: true };
    },
    markScanned(taskId) {
      const task = tasks.get(taskId);
      if (task) task.scanned = true;
    },
    expire(taskId) {
      const task = tasks.get(taskId);
      if (task) task.status = "expired";
    },
    complete(taskId, { credentials, externalUserId }) {
      const task = tasks.get(taskId);
      if (!task) throw new Error(`unknown task ${taskId}`);
      task.status = "success";
      task.credentials = credentials;
      task.externalUserId = externalUserId;
    },
    advance: now.advance,
  };
}

const QQ_CREDENTIALS_A = {
  app_id: "qq-app-a",
  app_secret: "qq-secret-a",
  user_openid: "openid_a",
};
const QQ_CREDENTIALS_B = {
  app_id: "qq-app-b",
  app_secret: "qq-secret-b",
  user_openid: "openid_b",
};
const WECHAT_CREDENTIALS_A = {
  account_id: "wx-bot-a",
  bot_token: "wx-token-a",
  base_url: "https://ilinkai.weixin.qq.com",
  user_id: "wx-user-a",
};

async function startHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt133-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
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
  const octop = createFakeOctop(clock);
  const bindings = createImBindingService({
    stateDir,
    env: {},
    now,
    publicOrigin: PUBLIC_ORIGIN,
    octopClient: octop,
  });
  return { dir, stateDir, clock, now, runtime, ask, conversation, bindings, octop };
}

async function bindQr(harness, { accountId, platform, credentials, externalUserId }) {
  const started = await harness.bindings.startQrBind({ accountId, platform });
  harness.octop.complete(started.taskId, { credentials, externalUserId });
  return await harness.bindings.pollQrBind({ accountId, platform, taskId: started.taskId });
}

function createRunner(h) {
  return createOctopBindingRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    publicOrigin: PUBLIC_ORIGIN,
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
}

test("AGT-133 QR state machine is pending/scanned/success, persists 0600 credentials and unbinds immediately", async (t) => {
  const h = await startHarness(t);

  const started = await h.bindings.startQrBind({ accountId: ACCOUNT_A, platform: "qq" });
  assert.equal(started.status, "pending");
  assert.match(started.taskId, /^task_qq_/);
  assert.match(started.qrcodeUrl, /^https:\/\//);

  const pending = await h.bindings.pollQrBind({
    accountId: ACCOUNT_A,
    platform: "qq",
    taskId: started.taskId,
  });
  assert.equal(pending.status, "pending");

  h.octop.markScanned(started.taskId);
  const scanned = await h.bindings.pollQrBind({
    accountId: ACCOUNT_A,
    platform: "qq",
    taskId: started.taskId,
  });
  assert.equal(scanned.status, "scanned");
  assert.ok(scanned.scannedAt);

  h.octop.complete(started.taskId, { credentials: QQ_CREDENTIALS_A, externalUserId: "openid_a" });
  const success = await h.bindings.pollQrBind({
    accountId: ACCOUNT_A,
    platform: "qq",
    taskId: started.taskId,
  });
  assert.equal(success.status, "success");
  assert.equal(success.binding.status, "bound");

  const listed = await h.bindings.listBindings({ accountId: ACCOUNT_A });
  const qq = listed.platforms.find((item) => item.platform === "qq");
  assert.equal(qq.status, "bound");
  assert.equal(qq.externalUserIdMasked.includes("qq-secret"), false);
  const serialized = JSON.stringify(listed);
  assert.equal(serialized.includes("qq-secret-a"), false);
  assert.equal(serialized.includes("app_secret"), false);

  const credentialsPath = join(h.bindings.root, "credentials", ACCOUNT_A, "qq.json");
  const stored = JSON.parse(await readFile(credentialsPath, "utf8"));
  assert.equal(stored.secret, "qq-secret-a");
  assert.equal((await stat(credentialsPath)).mode & 0o777, 0o600);

  // A fresh process resolves the same binding from disk.
  const restarted = createImBindingService({ stateDir: h.stateDir, env: {}, now: h.now, octopClient: h.octop });
  const resolved = await restarted.resolveInbound({ platform: "qq", externalUserId: "openid_a" });
  assert.equal(resolved.accountId, ACCOUNT_A);

  const removed = await h.bindings.unbind({ accountId: ACCOUNT_A, platform: "qq" });
  assert.equal(removed.unbound, true);
  assert.deepEqual(h.octop.disconnects, ["qq"]);
  assert.equal(await h.bindings.resolveInbound({ platform: "qq", externalUserId: "openid_a" }), null);
  await assert.rejects(() => readFile(credentialsPath, "utf8"), /ENOENT/);
  const after = await h.bindings.listBindings({ accountId: ACCOUNT_A });
  assert.equal(after.platforms.find((item) => item.platform === "qq").status, "unbound");
});

test("AGT-133 expired QR sessions never bind and can be restarted", async (t) => {
  const h = await startHarness(t);
  const started = await h.bindings.startQrBind({ accountId: ACCOUNT_A, platform: "qq" });
  h.octop.expire(started.taskId);
  const expired = await h.bindings.pollQrBind({
    accountId: ACCOUNT_A,
    platform: "qq",
    taskId: started.taskId,
  });
  assert.equal(expired.status, "expired");
  assert.equal(
    (await h.bindings.listBindings({ accountId: ACCOUNT_A })).platforms.find((item) => item.platform === "qq").status,
    "unbound",
  );

  // Start also expires by wall clock even if the sidecar is never polled again.
  const second = await h.bindings.startQrBind({ accountId: ACCOUNT_A, platform: "wechat" });
  h.clock.advance(h.bindings.qrTtlMs + 1);
  const timedOut = await h.bindings.pollQrBind({
    accountId: ACCOUNT_A,
    platform: "wechat",
    taskId: second.taskId,
  });
  assert.equal(timedOut.status, "expired");
});

test("AGT-133 an external identity already bound to another account cannot be stolen", async (t) => {
  const h = await startHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: { ...QQ_CREDENTIALS_A, user_openid: "openid_shared" },
    externalUserId: "openid_shared",
  });

  const started = await h.bindings.startQrBind({ accountId: ACCOUNT_B, platform: "qq" });
  h.octop.complete(started.taskId, {
    credentials: { ...QQ_CREDENTIALS_B, user_openid: "openid_shared" },
    externalUserId: "openid_shared",
  });
  const conflicted = await h.bindings.pollQrBind({
    accountId: ACCOUNT_B,
    platform: "qq",
    taskId: started.taskId,
  });
  assert.equal(conflicted.status, "failed");
  assert.equal(conflicted.error, "identity_already_bound");
  assert.equal(
    (await h.bindings.listBindings({ accountId: ACCOUNT_B })).platforms.find((item) => item.platform === "qq").status,
    "unbound",
  );
  assert.equal(
    (await h.bindings.resolveInbound({ platform: "qq", externalUserId: "openid_shared" })).accountId,
    ACCOUNT_A,
  );
});

test("AGT-133 unbound users get guidance, two accounts stay isolated, and unbinding stops the model", async (t) => {
  const h = await startHarness(t);
  const runner = createRunner(h);

  const unbound = await runner.runTurn({ platform: "qq", externalUserId: "openid_unknown", text: "hello-a" });
  assert.equal(unbound.status, "succeeded");
  assert.match(unbound.text, /绑定/);
  assert.equal(h.runtime.calls.length, 0);

  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS_A,
    externalUserId: "openid_a",
  });
  await bindQr(h, {
    accountId: ACCOUNT_B,
    platform: "wechat",
    credentials: WECHAT_CREDENTIALS_A,
    externalUserId: "wx-user-a",
  });

  const turnA = await runner.runTurn({ platform: "qq", externalUserId: "openid_a", text: "hello-a" });
  const turnB = await runner.runTurn({ platform: "wechat", externalUserId: "wx-user-a", text: "hello-b" });
  assert.equal(turnA.text, "answer-for-a");
  assert.equal(turnB.text, "answer-for-b");
  assert.notEqual(turnA.conversationId, turnB.conversationId);

  const listA = await h.conversation.listConversations({}, { accountId: ACCOUNT_A });
  const listB = await h.conversation.listConversations({}, { accountId: ACCOUNT_B });
  assert.deepEqual(listA.conversations.map((item) => item.conversationId), [turnA.conversationId]);
  assert.deepEqual(listB.conversations.map((item) => item.conversationId), [turnB.conversationId]);
  await assert.rejects(
    () => h.conversation.getConversation(turnA.conversationId, { accountId: ACCOUNT_B }),
    /not found|NOT_FOUND|not_found/i,
  );

  await h.bindings.unbind({ accountId: ACCOUNT_A, platform: "qq" });
  const afterUnbind = await runner.runTurn({ platform: "qq", externalUserId: "openid_a", text: "hello-a" });
  assert.match(afterUnbind.text, /绑定/);
  assert.equal(h.runtime.calls.length, 2, "an unbound message after unbinding must not reach the model");
});

test("AGT-133 a kicked/expired credential is visible and stops routing", async (t) => {
  const h = await startHarness(t);
  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "wechat",
    credentials: WECHAT_CREDENTIALS_A,
    externalUserId: "wx-user-a",
  });

  await h.bindings.markBindingInvalid({
    accountId: ACCOUNT_A,
    platform: "wechat",
    reason: "session_expired",
  });
  const listed = await h.bindings.listBindings({ accountId: ACCOUNT_A });
  const wechat = listed.platforms.find((item) => item.platform === "wechat");
  assert.equal(wechat.status, "invalid");
  assert.equal(wechat.error, "session_expired");
  assert.equal(await h.bindings.resolveInbound({ platform: "wechat", externalUserId: "wx-user-a" }), null);

  const runner = createRunner(h);
  const refused = await runner.runTurn({ platform: "wechat", externalUserId: "wx-user-a", text: "hello-a" });
  assert.match(refused.text, /绑定/);
  assert.equal(h.runtime.calls.length, 0);
});

async function startBridge(t, h) {
  const bridge = createOctopBridgeServer({
    runner: createRunner(h),
    bindings: h.bindings,
    secret: BRIDGE_SECRET,
    host: "127.0.0.1",
    port: 0,
    logger: { info() {}, warn() {} },
  });
  await bridge.start();
  t.after(() => bridge.stop().catch(() => {}));

  async function post(path, body, { sign = true, timestamp = String(Date.now()) } = {}) {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const headers = { "content-type": "application/json", accept: "application/json" };
    if (sign) {
      headers["x-octop-timestamp"] = timestamp;
      headers["x-octop-signature"] = signOctopRequest({
        secret: BRIDGE_SECRET,
        timestamp,
        method: "POST",
        path,
        body: raw,
      });
    }
    const response = await fetch(new URL(path, bridge.address.url), {
      method: "POST",
      headers,
      body: raw,
      signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  return { bridge, post };
}

test("AGT-133 the loopback bridge rejects unsigned traffic and routes only bound identities", async (t) => {
  const h = await startHarness(t);
  const { post } = await startBridge(t, h);

  const unsigned = await post("/v1/inbound", { platform: "qq", externalUserId: "openid_a", text: "hello-a" }, { sign: false });
  assert.equal(unsigned.status, 401);

  const stale = await post(
    "/v1/inbound",
    { platform: "qq", externalUserId: "openid_a", text: "hello-a" },
    { timestamp: String(Date.now() - 10 * 60_000) },
  );
  assert.equal(stale.status, 401);

  const unbound = await post("/v1/inbound", { platform: "qq", externalUserId: "openid_missing", text: "hello-a" });
  assert.equal(unbound.status, 200);
  assert.match(unbound.body.data.text, /绑定/);
  assert.equal(h.runtime.calls.length, 0);

  await bindQr(h, {
    accountId: ACCOUNT_A,
    platform: "qq",
    credentials: QQ_CREDENTIALS_A,
    externalUserId: "openid_a",
  });
  const bound = await post("/v1/inbound", { platform: "qq", externalUserId: "openid_a", text: "hello-a" });
  assert.equal(bound.status, 200);
  assert.equal(bound.body.data.text, "answer-for-a");

  const invalidated = await post("/v1/channels/invalid", {
    platform: "qq",
    externalUserId: "openid_a",
    reason: "kicked",
  });
  assert.equal(invalidated.status, 200);
  assert.equal(invalidated.body.data.invalidated, true);
  assert.equal(await h.bindings.resolveInbound({ platform: "qq", externalUserId: "openid_a" }), null);
});

function cookieHeader(sessionId) {
  return `cloud_pi_session=${sessionId}`;
}

async function startApi(t, h) {
  const sessions = { sid_a: ACCOUNT_A, sid_b: ACCOUNT_B };
  const browserSession = {
    async authenticate(headers) {
      const cookie = String(headers?.cookie ?? "");
      for (const [sid, accountId] of Object.entries(sessions)) {
        if (cookie.includes(`cloud_pi_session=${sid}`)) return { ok: true, accountId };
      }
      return { ok: false };
    },
  };
  const api = createManagementApi({
    scheduler: { async listSchedules() { return []; } },
    host: "127.0.0.1",
    port: 0,
    publicOrigin: PUBLIC_ORIGIN,
    browserSession,
    imBindings: h.bindings,
    logger: { info() {}, warn() {} },
    shutdownTimeoutMs: 300,
  });
  const address = await api.start();
  t.after(() => api.stop().catch(() => {}));
  async function request(method, path, { sid, body, origin } = {}) {
    const headers = { accept: "application/json" };
    if (sid) headers.cookie = cookieHeader(sid);
    if (origin) headers.origin = origin;
    const init = { method, headers, signal: AbortSignal.timeout(5_000) };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetch(new URL(path, address.url), init);
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  }
  return { request };
}

test("AGT-133 Web QR API is authenticated, origin-checked and never returns credentials", async (t) => {
  const h = await startHarness(t);
  const { request } = await startApi(t, h);

  const anonymous = await request("POST", "/v1/im/bindings/qr", { body: { platform: "qq" } });
  assert.equal(anonymous.status, 401);

  const withoutOrigin = await request("POST", "/v1/im/bindings/qr", { sid: "sid_a", body: { platform: "qq" } });
  assert.equal(withoutOrigin.status, 403);

  const started = await request("POST", "/v1/im/bindings/qr", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "qq" },
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.data.status, "pending");
  const taskId = started.body.data.taskId;

  const pending = await request("POST", "/v1/im/bindings/qr/poll", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "qq", taskId },
  });
  assert.equal(pending.status, 200);
  assert.equal(pending.body.data.status, "pending");

  h.octop.complete(taskId, { credentials: QQ_CREDENTIALS_A, externalUserId: "openid_a" });
  const success = await request("POST", "/v1/im/bindings/qr/poll", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "qq", taskId },
  });
  assert.equal(success.status, 200);
  assert.equal(success.body.data.status, "success");
  assert.equal(success.text.includes("qq-secret-a"), false);

  const listed = await request("GET", "/v1/im/bindings", { sid: "sid_a" });
  assert.equal(listed.status, 200);
  assert.ok(listed.body.data.qrPlatforms.includes("qq"));
  assert.ok(listed.body.data.qrPlatforms.includes("wechat"));
  assert.equal(listed.body.data.platforms.find((item) => item.platform === "qq").status, "bound");
  assert.equal(listed.text.includes("qq-secret-a"), false);

  const otherAccount = await request("GET", "/v1/im/bindings", { sid: "sid_b" });
  assert.equal(otherAccount.body.data.platforms.find((item) => item.platform === "qq").status, "unbound");

  const alreadyBound = await request("POST", "/v1/im/bindings/qr", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "qq" },
  });
  assert.equal(alreadyBound.status, 409);

  const unsupported = await request("POST", "/v1/im/bindings/qr", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "telegram" },
  });
  assert.equal(unsupported.status, 400);
});

test("AGT-133 octop client refuses non-loopback URLs and signs every request", async () => {
  assert.throws(
    () => createOctopClient({ baseUrl: "http://example.com:9000", secret: BRIDGE_SECRET }),
    /loopback/,
  );
  assert.throws(() => createOctopClient({ baseUrl: "https://127.0.0.1:9000", secret: BRIDGE_SECRET }), /http/);

  const seen = [];
  const fetchImpl = async (url, init) => {
    const body = init.body ?? "";
    seen.push({
      url: String(url),
      method: init.method,
      body,
      timestamp: init.headers["x-octop-timestamp"],
      signature: init.headers["x-octop-signature"],
    });
    return new Response(
      JSON.stringify({
        ok: true,
        data: { platform: "qq", taskId: "task_1", qrcodeUrl: "https://qr.example.test/1" },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const client = createOctopClient({ baseUrl: "http://127.0.0.1:8795", secret: BRIDGE_SECRET, fetchImpl });
  const qr = await client.fetchQrCode("qq");
  assert.equal(qr.taskId, "task_1");
  assert.equal(seen.length, 1);
  assert.equal(
    verifyOctopRequest({
      secret: BRIDGE_SECRET,
      timestamp: seen[0].timestamp,
      method: seen[0].method,
      path: "/v1/qr/qq",
      body: seen[0].body,
      signature: seen[0].signature,
      now: Number(seen[0].timestamp),
    }),
    true,
  );
  assert.equal(seen[0].body.includes("secret"), false);
});
