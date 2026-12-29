/**
 * Shared AGT-133 fixtures: deterministic clocks, model runtime, fake octop
 * sidecar, real binding/ask/conversation stores, and the systemd lifecycle
 * recorder. Keeping these in one place stops the binding and lifecycle tests
 * from drifting or duplicating the same constructor blocks.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { browserHeaders } from "./browser-session.mjs";
import { createAskService } from "../../src/api/ask-service.mjs";
import { createConversationService } from "../../src/api/conversation-service.mjs";
import { createManagementApi } from "../../src/api/server.mjs";
import { createAskStore } from "../../src/ask/store.mjs";
import { createConversationStore } from "../../src/conversation/store.mjs";
import { createImBindingService } from "../../src/im/bindings.mjs";
import { createOctopBindingRunner } from "../../src/im/octop-binding.mjs";
import { createOctopLifecycle } from "../../src/im/octop-lifecycle.mjs";
import { createMemoryStore } from "../../src/memory/store.mjs";
import { addCleanupStop, useTempDir } from "./temp-app.mjs";

export const ACCOUNT_A = "acct_qr_alice";
export const ACCOUNT_B = "acct_qr_bob";
export const PUBLIC_ORIGIN = "https://pi.6260381.xyz";
export const BRIDGE_SECRET = "local-bridge-secret-0123456789";

export const QQ_CREDENTIALS_A = {
  app_id: "qq-app-a",
  app_secret: "qq-secret-a",
  user_openid: "openid_a",
};
export const QQ_CREDENTIALS_B = {
  app_id: "qq-app-b",
  app_secret: "qq-secret-b",
  user_openid: "openid_b",
};
export const WECHAT_CREDENTIALS_A = {
  account_id: "wx-bot-a",
  bot_token: "wx-token-a",
  base_url: "https://ilinkai.weixin.qq.com",
  user_id: "wx-user-a",
};

export function createClock(iso = "2026-12-13T02:00:00.000Z") {
  let value = Date.parse(iso);
  return {
    now: () => new Date(value),
    advance(ms) {
      value += ms;
    },
  };
}

export function createEchoRuntime() {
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

export function createFakeOctop(now) {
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

export async function startHarness(
  t,
  { prefix = "cloud-pi-agt133-", withOctop = true, bindings: bindingOptions = {} } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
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
  const octop = withOctop ? createFakeOctop(clock) : null;
  const nativeTransport = bindingOptions.transport === "native" ? createFakeOctop(clock) : null;
  const bindings = createImBindingService({
    stateDir,
    env: {},
    now,
    publicOrigin: PUBLIC_ORIGIN,
    transport: "octop",
    ...(octop ? { octopClient: octop } : {}),
    ...(nativeTransport ? { nativeTransport } : {}),
    ...bindingOptions,
  });
  return { dir, stateDir, clock, now, runtime, ask, conversation, bindings, octop, nativeTransport };
}

export async function bindQr(harness, { accountId, platform, credentials, externalUserId }) {
  const transport = harness.nativeTransport ?? harness.octop;
  const started = await harness.bindings.startQrBind({ accountId, platform });
  transport.complete(started.taskId, { credentials, externalUserId });
  return await harness.bindings.pollQrBind({ accountId, platform, taskId: started.taskId });
}

export function createRunner(h) {
  return createOctopBindingRunner({
    bindings: h.bindings,
    conversation: h.conversation,
    ask: h.ask,
    publicOrigin: PUBLIC_ORIGIN,
    pollIntervalMs: 5,
    timeoutMs: 2_000,
  });
}

export async function makeMarkerDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-octop-life-"));
  useTempDir(t, dir);
  return dir;
}

export function createLifecycleHarness({ markerPath, unit = "cloud-pi-octop-gateway" }) {
  const calls = [];
  const lifecycle = createOctopLifecycle({
    unit,
    markerPath,
    runCommand: async (command, args) => {
      calls.push({ command, args });
    },
  });
  return { calls, lifecycle };
}

export function createScriptedOctop({ taskId, qrcodeUrl, poll }) {
  return {
    async fetchQrCode(platform) {
      return { platform, taskId, qrcodeUrl };
    },
    async pollQr() {
      return poll();
    },
    async disconnect() {
      return { disconnected: true };
    },
  };
}

export function createLifecycleBindings({ dir, octop, lifecycle }) {
  return createImBindingService({
    stateDir: join(dir, "state"),
    env: {},
    transport: "octop",
    octopClient: octop,
    octopLifecycle: lifecycle,
  });
}

export async function startApi(t, h, { sessions = { sid_a: ACCOUNT_A, sid_b: ACCOUNT_B }, publicOrigin = PUBLIC_ORIGIN } = {}) {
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
    publicOrigin,
    browserSession,
    imBindings: h.bindings,
    logger: { info() {}, warn() {} },
    shutdownTimeoutMs: 300,
  });
  const address = await api.start();
  addCleanupStop(t, () => api.stop().catch(() => {}));
  async function request(method, path, { sid, body, origin } = {}) {
    const headers = { accept: "application/json" };
    if (sid) Object.assign(headers, browserHeaders(sid));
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

export async function assertAccountIsolation(h, turnA, turnB, { accountA, accountB }) {
  const listA = await h.conversation.listConversations({}, { accountId: accountA });
  const listB = await h.conversation.listConversations({}, { accountId: accountB });
  assert.deepEqual(listA.conversations.map((item) => item.conversationId), [turnA.conversationId]);
  assert.deepEqual(listB.conversations.map((item) => item.conversationId), [turnB.conversationId]);
  await assert.rejects(
    () => h.conversation.getConversation(turnA.conversationId, { accountId: accountB }),
    /not found|NOT_FOUND|not_found/i,
  );
  await assert.rejects(
    () => h.conversation.getConversation(turnB.conversationId, { accountId: accountA }),
    /not found|NOT_FOUND|not_found/i,
  );
}
