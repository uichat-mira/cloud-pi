/**
 * AGT-117: multi-turn conversations, cross-session memory and Mira ID instance
 * short-ticket authentication.
 *
 * The HTTP server, conversation/memory/ask stores and EdDSA verification are the
 * real modules. Only the model runtime is a deterministic double. Tickets are
 * signed with a real Ed25519 key and verified through a JWKS fetch seam, so the
 * four pinned claims (issuer, app_id, service_id, resource) are exercised for
 * real rather than mocked.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signWithKey } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManagementApi } from "../src/api/server.mjs";
import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import {
  createInstanceTicketAuthenticator,
  loadConversationAuthConfig,
} from "../src/api/instance-auth.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createMemoryWriteTool } from "../src/conversation/memory-tool.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const NOW_MS = Date.parse("2026-12-12T03:00:00.000Z");
const ACCOUNT_A = "acct_conv_a";
const ACCOUNT_B = "acct_conv_b";
const APP_ID = "cloud-pi-6260381";
const ENV = Object.freeze({
  CLOUD_AGENT_APP_ID: APP_ID,
  CLOUD_AGENT_PUBLIC_ORIGIN: "https://pi.6260381.xyz",
  CLOUD_AGENT_MCP_JWKS_URL: "https://auth.example.test/jwks",
});
const CONFIG = loadConversationAuthConfig(ENV);

test("AGT-117 conversation auth defaults to the official Cloud Auth JWKS", () => {
  const defaults = loadConversationAuthConfig({
    CLOUD_AGENT_APP_ID: APP_ID,
    CLOUD_AGENT_PUBLIC_ORIGIN: "https://pi.6260381.xyz",
  });
  assert.equal(defaults.jwksUrl, "https://cloud-auth.tomzlab.cn/.well-known/jwks.json");
  assert.equal(CONFIG.jwksUrl, "https://auth.example.test/jwks");
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function encode(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signTicket(payload, privateKey, kid = "kid-1") {
  const header = { alg: "EdDSA", typ: "JWT", kid };
  const signingInput = `${encode(header)}.${encode(payload)}`;
  const signature = signWithKey(null, Buffer.from(signingInput, "ascii"), privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

function credentialFixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  function ticket(overrides = {}) {
    const payload = {
      iss: "mira:cloud-auth",
      sub: ACCOUNT_A,
      device_id: "device-1",
      aud: CONFIG.resource,
      app_id: APP_ID,
      service_id: "conversation",
      resource: CONFIG.resource,
      scope: ["conversation"],
      iat: Math.floor(NOW_MS / 1_000) - 10,
      nbf: Math.floor(NOW_MS / 1_000) - 10,
      exp: Math.floor(NOW_MS / 1_000) + 300,
      ...overrides,
    };
    return signTicket(payload, privateKey);
  }
  return {
    ticket,
    jwks: { keys: [{ ...jwk, kid: "kid-1", alg: "EdDSA", use: "sig" }] },
  };
}

/** Echoes a marker derived from the assembled prompt so history/memory is visible. */
function createEchoRuntime() {
  const calls = [];
  const toolNames = [];
  return {
    calls,
    toolNames,
    model: { providerId: "fake", modelId: "fake-model" },
    async run(prompt, { onEvent, customTools } = {}) {
      calls.push(prompt);
      toolNames.push((customTools ?? []).map((tool) => tool.name));
      let text = "ok";
      if (prompt.includes("记忆锚点-茶")) text = "recall:记忆锚点-茶";
      else if (prompt.includes("第一轮事实")) text = "ack:第一轮事实";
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

async function startHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt117-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const now = () => new Date(NOW_MS);

  const askStore = createAskStore({ stateDir, env: ENV, now });
  const conversationStore = createConversationStore({ stateDir, env: ENV, now });
  const memoryStore = createMemoryStore({ stateDir, env: ENV, now });
  const runtime = createEchoRuntime();
  const askService = createAskService({ store: askStore, runtime, now, quota: false, logger: { warn() {} } });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask: askService,
    now,
    logger: { warn() {} },
  });

  const fixture = credentialFixture();
  const instanceAuth = createInstanceTicketAuthenticator({
    config: CONFIG,
    now: () => NOW_MS,
    fetchImpl: async (url) => {
      assert.equal(url, ENV.CLOUD_AGENT_MCP_JWKS_URL);
      return new Response(JSON.stringify(fixture.jwks), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const api = createManagementApi({
    scheduler: { async listSchedules() { return []; } },
    host: "127.0.0.1",
    port: 0,
    env: ENV,
    now,
    logger: { info() {}, warn() {} },
    shutdownTimeoutMs: 300,
    askService,
    conversation,
    instanceAuth,
    askAccountId: "direct-default",
  });
  const address = await api.start();
  addCleanupStop(t, async () => {
    await api.stop().catch(() => {});
  });

  async function request(method, path, { token, headers = {}, body } = {}) {
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(5_000) };
    if (token !== undefined) init.headers.authorization = token;
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetch(new URL(path, address.url), init);
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, body: json, text };
  }

  const tokenA = `Bearer ${fixture.ticket({ sub: ACCOUNT_A })}`;
  const tokenB = `Bearer ${fixture.ticket({ sub: ACCOUNT_B })}`;

  async function waitForRun(accountToken, runId, statuses = ["done"], timeoutMs = 2_000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await request("GET", `/v1/ask/${runId}`, { token: accountToken });
      if (last.status === 200 && statuses.includes(last.body?.data?.status)) return last.body.data;
      await delay(5);
    }
    throw new Error(`run ${runId} did not reach ${statuses.join("/")}: ${JSON.stringify(last?.body)}`);
  }

  async function waitForAssistant(accountToken, conversationId, timeoutMs = 2_000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await request("GET", `/v1/conversations/${conversationId}/messages`, { token: accountToken });
      const assistant = (last.body?.data?.messages ?? []).filter((message) => message.role === "assistant");
      if (assistant.length > 0 && assistant.at(-1).status !== "running") return assistant.at(-1);
      await delay(5);
    }
    throw new Error(`assistant message never settled: ${JSON.stringify(last?.body)}`);
  }

  async function append(accountToken, conversationId, content, extra = {}) {
    return await request("POST", `/v1/conversations/${conversationId}/messages`, {
      token: accountToken,
      body: { content, ...extra },
    });
  }

  return {
    dir,
    stateDir,
    api,
    address,
    askStore,
    conversationStore,
    memoryStore,
    runtime,
    fixture,
    request,
    tokenA,
    tokenB,
    waitForRun,
    waitForAssistant,
    append,
  };
}

async function createConversation(harness, token = harness.tokenA) {
  const response = await harness.request("POST", "/v1/conversations", { token, body: {} });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}

test("AGT-117 two turns: the second answer sees the first turn and meta is additive", async (t) => {
  const harness = await startHarness(t);
  const conversation = await createConversation(harness);

  const first = await harness.append(harness.tokenA, conversation.conversationId, "第一轮事实 alpha");
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const firstRun = await harness.waitForRun(harness.tokenA, first.body.data.runId);
  assert.equal(firstRun.status, "done");

  const second = await harness.append(harness.tokenA, conversation.conversationId, "第二轮问题");
  assert.equal(second.status, 202);
  const secondRun = await harness.waitForRun(harness.tokenA, second.body.data.runId);

  assert.ok(harness.runtime.calls[1].includes("第一轮事实 alpha"), "history must include the first user message");
  assert.ok(harness.runtime.calls[1].includes("ack:第一轮事实"), "history must include the first assistant answer");
  const assistant = await harness.waitForAssistant(harness.tokenA, conversation.conversationId);
  assert.equal(assistant.content, "ack:第一轮事实");

  const events = await harness.askStore.readEvents(ACCOUNT_A, second.body.data.runId, 1);
  assert.deepEqual(events.map((event) => event.seq), events.map((_event, index) => index + 1));
  assert.equal(events.filter((event) => event.type === "done").length, 1);
  const meta = events.find((event) => event.type === "meta").data;
  assert.equal(meta.conversationId, conversation.conversationId);
  assert.equal(meta.turnIndex, 2);
  assert.ok(meta.contextTurns >= 1);
  assert.equal(meta.trimmed, false);
  assert.ok(Array.isArray(meta.memoryIdsUsed));
  assert.equal(secondRun.status, "done");
  assert.deepEqual(harness.runtime.toolNames.at(-1), ["memory_write"], "conversation runs must expose the governed memory tool");
});

test("AGT-117 memory is recalled in a new conversation and stops being used after deletion", async (t) => {
  const harness = await startHarness(t);
  const conversationA = await createConversation(harness);
  const memory = await harness.memoryStore.create({
    accountId: ACCOUNT_A,
    content: "记忆锚点-茶 用户喜欢绿茶",
    tags: ["饮料"],
    sourceConversationId: conversationA.conversationId,
  });

  const conversationB = await createConversation(harness);
  const recalled = await harness.append(harness.tokenA, conversationB.conversationId, "我喜欢什么饮料？");
  assert.equal(recalled.status, 202);
  await harness.waitForRun(harness.tokenA, recalled.body.data.runId);
  assert.ok(harness.runtime.calls.at(-1).includes("记忆锚点-茶"), "memory must be injected into the prompt");
  const events = await harness.askStore.readEvents(ACCOUNT_A, recalled.body.data.runId, 1);
  const meta = events.find((event) => event.type === "meta").data;
  assert.deepEqual(meta.memoryIdsUsed, [memory.memoryId]);
  assert.equal((await harness.waitForAssistant(harness.tokenA, conversationB.conversationId)).content, "recall:记忆锚点-茶");

  const deleted = await harness.request("DELETE", `/v1/memory/${memory.memoryId}`, { token: harness.tokenA });
  assert.equal(deleted.status, 204);
  const listed = await harness.request("GET", "/v1/memory", { token: harness.tokenA });
  assert.equal(listed.body.data.memory.length, 0);

  const conversationC = await createConversation(harness);
  const afterDelete = await harness.append(harness.tokenA, conversationC.conversationId, "我喜欢什么饮料？");
  assert.equal(afterDelete.status, 202);
  await harness.waitForRun(harness.tokenA, afterDelete.body.data.runId);
  assert.equal(harness.runtime.calls.at(-1).includes("记忆锚点-茶"), false, "deleted memory must not be recalled");
  const afterEvents = await harness.askStore.readEvents(ACCOUNT_A, afterDelete.body.data.runId, 1);
  assert.deepEqual(afterEvents.find((event) => event.type === "meta").data.memoryIdsUsed, []);
});

test("AGT-117 the memory_write tool is account-bound and rejects credential-like content", async (t) => {
  const harness = await startHarness(t);
  const toolA = createMemoryWriteTool({ memoryStore: harness.memoryStore, accountId: ACCOUNT_A });
  const ok = await toolA.execute("call-1", { content: "用户偏好简短回答", tags: ["风格"] });
  assert.equal(ok.isError, undefined);
  const stored = await harness.memoryStore.list(ACCOUNT_A);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].accountId, ACCOUNT_A);

  const forbidden = await toolA.execute("call-2", { content: "api_key=placeholder-value" });
  assert.equal(forbidden.isError, true);
  assert.match(forbidden.content[0].text, /credential/i);
  assert.equal((await harness.memoryStore.list(ACCOUNT_A)).length, 1);

  const toolB = createMemoryWriteTool({ memoryStore: harness.memoryStore, accountId: ACCOUNT_B });
  await toolB.execute("call-3", { content: "B 的私有偏好" });
  const bOnly = await harness.memoryStore.list(ACCOUNT_B);
  assert.equal(bOnly.length, 1);
  assert.equal((await harness.memoryStore.list(ACCOUNT_A)).some((entry) => entry.content.includes("B 的私有")), false);
});

test("AGT-117 another account cannot read, list, append or delete a conversation or memory", async (t) => {
  const harness = await startHarness(t);
  const conversation = await createConversation(harness);
  const memory = await harness.memoryStore.create({
    accountId: ACCOUNT_A,
    content: "A 的私有记忆",
    sourceConversationId: conversation.conversationId,
  });
  const created = await harness.append(harness.tokenA, conversation.conversationId, "A 的私有问题");
  await harness.waitForRun(harness.tokenA, created.body.data.runId);
  await harness.waitForAssistant(harness.tokenA, conversation.conversationId);

  assert.equal((await harness.request("GET", `/v1/conversations/${conversation.conversationId}`, { token: harness.tokenB })).status, 404);
  assert.equal((await harness.request("GET", `/v1/conversations/${conversation.conversationId}/messages`, { token: harness.tokenB })).status, 404);
  assert.equal((await harness.request("PATCH", `/v1/conversations/${conversation.conversationId}`, { token: harness.tokenB, body: { title: "x" } })).status, 404);
  assert.equal((await harness.append(harness.tokenB, conversation.conversationId, "B 的越权消息")).status, 404);
  assert.equal((await harness.request("DELETE", `/v1/conversations/${conversation.conversationId}`, { token: harness.tokenB })).status, 404);
  assert.equal((await harness.request("DELETE", `/v1/memory/${memory.memoryId}`, { token: harness.tokenB })).status, 404);

  const listB = await harness.request("GET", "/v1/conversations", { token: harness.tokenB });
  assert.equal(listB.body.data.conversations.length, 0);
  const memoryB = await harness.request("GET", "/v1/memory", { token: harness.tokenB });
  assert.equal(memoryB.body.data.memory.length, 0);

  // A spoofed account header is ignored: the ticket subject wins.
  const spoofed = await harness.request("POST", "/v1/conversations", {
    token: harness.tokenB,
    headers: { "x-cloud-account-id": ACCOUNT_A },
    body: {},
  });
  assert.equal(spoofed.status, 201);
  const id = spoofed.body.data.conversationId;
  const listedA = await harness.request("GET", "/v1/conversations", { token: harness.tokenA });
  assert.equal(listedA.body.data.conversations.some((entry) => entry.conversationId === id), false);
  const listedB = await harness.request("GET", "/v1/conversations", { token: harness.tokenB });
  assert.ok(listedB.body.data.conversations.some((entry) => entry.conversationId === id));
});

test("AGT-117 deleting a conversation removes messages, ask events and cascades memory", async (t) => {
  const harness = await startHarness(t);
  const conversation = await createConversation(harness);
  const created = await harness.append(harness.tokenA, conversation.conversationId, "要删除的会话");
  const runId = created.body.data.runId;
  await harness.waitForRun(harness.tokenA, runId);
  await harness.waitForAssistant(harness.tokenA, conversation.conversationId);
  const memory = await harness.memoryStore.create({
    accountId: ACCOUNT_A,
    content: "来自已删除会话的记忆",
    sourceConversationId: conversation.conversationId,
  });

  const runDir = join(harness.stateDir, "ask", ACCOUNT_A, runId);
  const conversationDir = join(harness.stateDir, "conversations", ACCOUNT_A, conversation.conversationId);
  assert.ok(existsSync(runDir));
  assert.ok(existsSync(conversationDir));

  const deleted = await harness.request(
    "DELETE",
    `/v1/conversations/${conversation.conversationId}?cascade=memory`,
    { token: harness.tokenA },
  );
  assert.equal(deleted.status, 204);
  assert.equal(existsSync(runDir), false, "ask event log must be physically removed");
  assert.equal(existsSync(conversationDir), false, "conversation bodies must be physically removed");

  assert.equal((await harness.request("GET", `/v1/conversations/${conversation.conversationId}`, { token: harness.tokenA })).status, 404);
  assert.equal((await harness.request("GET", `/v1/conversations/${conversation.conversationId}/messages`, { token: harness.tokenA })).status, 404);
  assert.equal((await harness.request("GET", `/v1/ask/${runId}`, { token: harness.tokenA })).status, 404);
  assert.equal((await harness.request("GET", `/v1/ask/${runId}/events`, { token: harness.tokenA })).status, 404);
  assert.equal(await harness.memoryStore.get(ACCOUNT_A, memory.memoryId), null);

  // Default cascade keeps the memory but detaches its source conversation.
  const other = await createConversation(harness);
  const kept = await harness.memoryStore.create({
    accountId: ACCOUNT_A,
    content: "删除会话后仍保留的记忆",
    sourceConversationId: other.conversationId,
  });
  await harness.request("DELETE", `/v1/conversations/${other.conversationId}`, { token: harness.tokenA });
  const retained = await harness.memoryStore.get(ACCOUNT_A, kept.memoryId);
  assert.ok(retained);
  assert.equal(retained.sourceConversationId, null);
});

test("AGT-117 instance ticket auth rejects sessions and every wrong pin without leaking existence", async (t) => {
  const harness = await startHarness(t);
  const conversation = await createConversation(harness);
  const missingId = "c-20261212T030000-aaaaaa";

  const bare = await harness.request("GET", "/v1/conversations", {
    token: "Bearer mcs_v1.abcdefgh12345678",
  });
  assert.equal(bare.status, 401);
  assert.equal(bare.body.error.code, "unauthenticated");

  const noToken = await harness.request("GET", `/v1/conversations/${conversation.conversationId}`);
  assert.equal(noToken.status, 401);
  const noTokenMissing = await harness.request("GET", `/v1/conversations/${missingId}`);
  assert.equal(noTokenMissing.status, 401, "a bad credential must not reveal whether the resource exists");

  const wrong = [
    { aud: "https://pi.6260381.xyz/other" },
    { app_id: "app-other" },
    { service_id: "ask" },
    { resource: "https://pi.6260381.xyz/other" },
    { exp: Math.floor(NOW_MS / 1_000) - 120 },
    { iss: "mira:other" },
    { scope: ["other.read"] },
    { accountId: "attacker" },
  ];
  for (const overrides of wrong) {
    const token = `Bearer ${harness.fixture.ticket(overrides)}`;
    const existing = await harness.request("GET", `/v1/conversations/${conversation.conversationId}`, { token });
    const missing = await harness.request("GET", `/v1/conversations/${missingId}`, { token });
    assert.ok([401, 403].includes(existing.status), JSON.stringify(overrides));
    assert.equal(existing.status, missing.status, "resource existence must not change the auth result");
    assert.equal(JSON.stringify(existing.body).includes(conversation.conversationId), false);
  }

  const accepted = await harness.request("GET", `/v1/conversations/${conversation.conversationId}`, {
    token: harness.tokenA,
  });
  assert.equal(accepted.status, 200);
});

test("AGT-117 conversation idempotency returns the same run and does not duplicate messages", async (t) => {
  const harness = await startHarness(t);
  const conversation = await createConversation(harness);
  const first = await harness.append(harness.tokenA, conversation.conversationId, "重试消息", {
    clientRequestId: "retry-once",
  });
  assert.equal(first.status, 202);
  const second = await harness.append(harness.tokenA, conversation.conversationId, "重试消息", {
    clientRequestId: "retry-once",
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.data.reused, true);
  assert.equal(second.body.data.runId, first.body.data.runId);
  await harness.waitForRun(harness.tokenA, first.body.data.runId);
  const messages = await harness.request("GET", `/v1/conversations/${conversation.conversationId}/messages`, {
    token: harness.tokenA,
  });
  assert.equal(messages.body.data.messages.length, 2);
});

test("AGT-117 long history is trimmed while the event stream keeps strict seq", async (t) => {
  const harness = await startHarness(t);
  const conversation = await createConversation(harness);
  // Seed 26 terminal turns directly: this bounds model cost while exercising the
  // deterministic trimming policy.
  for (let index = 0; index < 26; index += 1) {
    await harness.conversationStore.appendMessage({
      accountId: ACCOUNT_A,
      conversationId: conversation.conversationId,
      role: "user",
      content: `历史用户 ${index}`,
      status: "done",
    });
    await harness.conversationStore.appendMessage({
      accountId: ACCOUNT_A,
      conversationId: conversation.conversationId,
      role: "assistant",
      content: `历史回答 ${index}`,
      status: "done",
    });
  }
  const created = await harness.append(harness.tokenA, conversation.conversationId, "最新问题");
  assert.equal(created.status, 202);
  await harness.waitForRun(harness.tokenA, created.body.data.runId);
  const events = await harness.askStore.readEvents(ACCOUNT_A, created.body.data.runId, 1);
  const meta = events.find((event) => event.type === "meta").data;
  assert.equal(meta.trimmed, true);
  assert.ok(meta.contextTurns <= 20);
  assert.ok(harness.runtime.calls.at(-1).includes("历史回答 25"), "the newest turn must be kept");
  assert.equal(harness.runtime.calls.at(-1).includes("历史用户 0"), false, "the oldest turn must be trimmed first");
  const probe = await harness.request("GET", `/v1/ask/${created.body.data.runId}/events`, {
    token: harness.tokenA,
  });
  assert.equal(probe.status, 200, probe.text);
  assert.match(probe.headers.get("content-type") ?? "", /^text\/event-stream/);
  const frames = probe.text
    .split("\n\n")
    .filter((block) => block.trim().length > 0)
    .map((block) => {
      const fields = {};
      for (const line of block.split("\n")) {
        const index = line.indexOf(":");
        if (index === -1) continue;
        fields[line.slice(0, index)] = line.slice(index + 1).trim();
      }
      return fields;
    })
    .filter((frame) => frame.event);
  const seq = frames.map((frame) => Number(frame.id));
  assert.deepEqual(seq, seq.map((_value, index) => index + 1));
  assert.equal(frames.filter((frame) => frame.event === "done").length, 1);
  assert.ok(frames.some((frame) => frame.event === "meta"));
  assert.ok(frames.some((frame) => frame.event === "delta"));
});

test("concurrent HTTP submissions share a retry, reject a competing turn and isolate other threads", async (t) => {
  const h = await startHarness(t);
  const first = await createConversation(h);
  const second = await createConversation(h);
  const gate = Promise.withResolvers();
  const echo = h.runtime.run;
  h.runtime.run = async (...args) => {
    await gate.promise;
    return echo(...args);
  };
  const post = (id, key) => h.append(h.tokenA, id, key, { clientRequestId: key });
  try {
    const pair = await Promise.all([post(first.conversationId, "retry"), post(first.conversationId, "retry")]);
    assert.deepEqual(pair.map((r) => r.status).sort(), [200, 202]);
    assert.equal(pair[0].body.data.runId, pair[1].body.data.runId);
    assert.equal(pair[0].body.data.assistantMessageId, pair[1].body.data.assistantMessageId);
    const other = await Promise.all([post(second.conversationId, "retry"), post(second.conversationId, "new")]);
    assert.deepEqual(other.map((r) => r.status).sort(), [202, 409]);
    assert.notEqual(other.find((r) => r.status === 202).body.data.runId, pair[0].body.data.runId);
  } finally {
    gate.resolve();
  }
  for (const { conversationId } of [first, second]) {
    assert.equal((await h.waitForAssistant(h.tokenA, conversationId)).status, "done");
    const page = await h.conversationStore.readMessages(ACCOUNT_A, conversationId);
    assert.deepEqual(page.messages.map((m) => m.role), ["user", "assistant"]);
  }
  assert.equal(h.runtime.calls.length, 2);
});

test("an interrupted legacy reservation becomes an error and releases its conversation", async (t) => {
  const h = await startHarness(t);
  const { conversationId } = await createConversation(h);
  await h.conversationStore.appendMessage({
    accountId: ACCOUNT_A, conversationId, role: "assistant", content: "", status: "running",
  });
  await h.conversationStore.updateConversation(ACCOUNT_A, conversationId, { activeRunId: "pending" });
  const next = await h.append(h.tokenA, conversationId, "继续");
  assert.equal(next.status, 202);
  await h.waitForAssistant(h.tokenA, conversationId);
  const page = await h.conversationStore.readMessages(ACCOUNT_A, conversationId);
  assert.deepEqual(page.messages.map((m) => m.status), ["error", "done", "done"]);
});
