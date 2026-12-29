/**
 * AGT-126: server-side multi-model registry, conversation-level model selection
 * and the public `GET /v1/models` projection.
 *
 * The real registry, ask store, conversation/memory stores and HTTP controller
 * are exercised. Only the model runtime is a deterministic double, so no real
 * provider key or network call is needed.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAskService } from "../src/api/ask-service.mjs";
import { createApiController } from "../src/api/controller.mjs";
import { createApiRouter } from "../src/api/router.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { loadOwnerGatewayConfig, createOwnerGateway } from "../src/api/owner-gateway.mjs";
import { ConfigError } from "../src/config.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { OAUTH_SESSION_COOKIE } from "../src/mira/oauth.mjs";
import {
  MODEL_REGISTRY_ERROR,
  ModelRegistryError,
  createModelRegistry,
} from "../src/models/registry.mjs";
import { createAgt027RuntimePort } from "../src/research/runtime/agt-027.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const NOW = new Date("2026-12-13T04:00:00.000Z");
const ACCOUNT = "acct_model_switch";
const SECRET_PRIMARY = "secret-key-primary-do-not-leak";
const SECRET_SECONDARY = "secret-key-secondary-do-not-leak";
const PRIMARY_URL = "https://llm.example.internal/v1";
const SECONDARY_URL = "https://llm2.example.internal/v1";

function registryDocument(overrides = {}) {
  return {
    defaultModelId: "chat-small",
    models: [
      {
        id: "chat-small",
        name: "Chat Small",
        provider: "primary",
        modelId: "small-model",
        baseUrl: PRIMARY_URL,
        apiKey: SECRET_PRIMARY,
        contextWindow: 32768,
        maxOutputTokens: 4096,
        enabled: true,
        ...overrides.small,
      },
      {
        id: "chat-vision",
        name: "Chat Vision",
        provider: "primary",
        modelId: "vision-model",
        baseUrl: PRIMARY_URL,
        apiKey: SECRET_PRIMARY,
        contextWindow: 131072,
        maxOutputTokens: 8192,
        supportsVision: true,
        enabled: true,
        ...overrides.vision,
      },
      {
        id: "chat-long",
        name: "Chat Long",
        provider: "secondary",
        modelId: "long-model",
        baseUrl: SECONDARY_URL,
        apiKey: SECRET_SECONDARY,
        contextWindow: 8192,
        maxOutputTokens: 2048,
        ...overrides.long,
      },
      {
        id: "chat-retired",
        name: "Retired",
        provider: "primary",
        modelId: "retired-model",
        baseUrl: PRIMARY_URL,
        enabled: false,
        ...overrides.retired,
      },
    ],
  };
}

function registryFrom(overrides) {
  return createModelRegistry({ env: {}, document: registryDocument(overrides) });
}

function createFakeRuntime() {
  const calls = [];
  return {
    calls,
    model: { providerId: "fake", modelId: "fake-runtime-model" },
    async run(prompt, { model, onEvent } = {}) {
      calls.push({ prompt, model });
      const text = `answered-by:${model?.id ?? "default"}`;
      onEvent?.({ type: "text_delta", delta: text });
      return {
        status: "succeeded",
        text,
        stopReason: "stop",
        durationMs: 1,
        usage: { input: 11, output: 7 },
      };
    },
  };
}

async function waitForRun(ask, runId, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await ask.get(runId, { accountId: ACCOUNT });
    if (["done", "error", "cancelled"].includes(last.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`run ${runId} did not settle: ${JSON.stringify(last)}`);
}

/** Wait for the conversation settle hook, not just the ask run terminal state. */
async function waitForSettled(h, conversationId, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    const { messages } = await h.conversationStore.readMessages(ACCOUNT, conversationId, { limit: 100 });
    last = messages.filter((message) => message.role === "assistant").at(-1);
    if (last && last.status !== "running") return last;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`conversation ${conversationId} did not settle: ${JSON.stringify(last)}`);
}

async function harness(t, overrides) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt126-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const env = {};
  const now = () => new Date(NOW);
  const askStore = createAskStore({ stateDir, env, now });
  const conversationStore = createConversationStore({ stateDir, env, now });
  const memoryStore = createMemoryStore({ stateDir, env, now });
  const runtime = createFakeRuntime();
  const ask = createAskService({ store: askStore, runtime, now, quota: false, logger: { warn() {} } });
  const registry = registryFrom(overrides);
  const warnings = [];
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask,
    now,
    modelRegistry: registry,
    logger: { warn: (message) => warnings.push(String(message)) },
  });
  return { dir, stateDir, askStore, conversationStore, memoryStore, runtime, ask, registry, conversation, warnings };
}

async function metaOf(askStore, runId) {
  const events = await askStore.readEvents(ACCOUNT, runId, 1);
  return events.find((event) => event.type === "meta").data;
}

test("AGT-126 registry exposes enabled public metadata only and classifies refusals", () => {
  const registry = registryFrom();

  assert.equal(registry.defaultModelId, "chat-small");
  const publicModels = registry.listPublic();
  assert.deepEqual(publicModels.map((entry) => entry.modelId), ["chat-small", "chat-vision", "chat-long"]);
  assert.equal(publicModels.some((entry) => entry.modelId === "chat-retired"), false);
  assert.deepEqual(publicModels.find((entry) => entry.modelId === "chat-vision"), {
    modelId: "chat-vision",
    name: "Chat Vision",
    provider: "primary",
    supportsVision: true,
    contextWindow: 131072,
    maxOutputTokens: 8192,
    enabled: true,
    default: false,
  });

  const serialized = JSON.stringify(publicModels);
  for (const secret of [SECRET_PRIMARY, SECRET_SECONDARY, PRIMARY_URL, SECONDARY_URL]) {
    assert.equal(serialized.includes(secret), false, `public metadata leaked ${secret}`);
  }

  assert.throws(
    () => registry.resolve("missing-model"),
    (error) => error instanceof ModelRegistryError && error.code === MODEL_REGISTRY_ERROR.UNKNOWN_MODEL,
  );
  assert.throws(
    () => registry.resolve("chat-retired"),
    (error) => error instanceof ModelRegistryError && error.code === MODEL_REGISTRY_ERROR.MODEL_DISABLED,
  );
});

test("AGT-126 registry keeps legacy single-model variables working", () => {
  const registry = createModelRegistry({
    env: {
      CLOUD_PI_MODEL_BASE_URL: PRIMARY_URL,
      CLOUD_PI_MODEL_API_KEY: SECRET_PRIMARY,
      CLOUD_PI_MODEL_ID: "legacy-model",
    },
  });
  assert.equal(registry.defaultModelId, "legacy-model");
  assert.deepEqual(registry.listPublic().map((entry) => entry.modelId), ["legacy-model"]);
  assert.equal(registry.resolve("legacy-model").modelId, "legacy-model");
});

test("AGT-126 registry rejects an enabled model without a server-side key", () => {
  assert.throws(
    () =>
      createModelRegistry({
        env: {},
        document: { models: [{ id: "x", provider: "p", modelId: "x", baseUrl: PRIMARY_URL }] },
      }),
    (error) => error instanceof ConfigError && error.fields.some((field) => field.endsWith(".apiKey")),
  );
});

test("AGT-126 explicit model drives meta.model, run.model and actual runtime selection; PATCH switches new runs only", async (t) => {
  const h = await harness(t);
  const created = await h.conversation.createConversation(
    { modelId: "chat-vision" },
    { accountId: ACCOUNT },
  );
  assert.equal(created.modelId, "chat-vision");

  const first = await h.conversation.appendMessage(
    created.conversationId,
    { content: "first turn" },
    { accountId: ACCOUNT },
  );
  const firstRun = await waitForRun(h.ask, first.runId);
  await waitForSettled(h, created.conversationId);
  const firstMeta = await metaOf(h.askStore, first.runId);
  assert.equal(firstMeta.model, "chat-vision");
  assert.equal(firstRun.model, "chat-vision");
  assert.equal(h.runtime.calls[0].model.id, "chat-vision");
  assert.equal(h.runtime.calls[0].model.modelId, "vision-model");

  const switched = await h.conversation.renameConversation(
    created.conversationId,
    { modelId: "chat-small" },
    { accountId: ACCOUNT },
  );
  assert.equal(switched.modelId, "chat-small");

  const second = await h.conversation.appendMessage(
    created.conversationId,
    { content: "second turn" },
    { accountId: ACCOUNT },
  );
  const secondRun = await waitForRun(h.ask, second.runId);
  await waitForSettled(h, created.conversationId);
  const secondMeta = await metaOf(h.askStore, second.runId);
  assert.equal(secondMeta.model, "chat-small");
  assert.equal(secondRun.model, "chat-small");
  assert.equal(h.runtime.calls[1].model.id, "chat-small");

  // History is immutable: the first run still records the original model.
  assert.equal((await h.ask.get(first.runId, { accountId: ACCOUNT })).model, "chat-vision");
  const messages = await h.conversationStore.readMessages(ACCOUNT, created.conversationId);
  assert.equal(messages.messages.filter((message) => message.role === "assistant")[0].content, "answered-by:chat-vision");
});

test("AGT-126 unset model uses the instance default and disabled/unknown models are refused without fallback", async (t) => {
  const h = await harness(t);
  const created = await h.conversation.createConversation({}, { accountId: ACCOUNT });
  assert.equal(created.modelId, "chat-small");

  const run = await h.conversation.appendMessage(
    created.conversationId,
    { content: "default model turn" },
    { accountId: ACCOUNT },
  );
  await waitForRun(h.ask, run.runId);
  await waitForSettled(h, created.conversationId);
  assert.equal((await metaOf(h.askStore, run.runId)).model, "chat-small");
  assert.equal(h.runtime.calls[0].model.id, "chat-small");

  await assert.rejects(
    h.conversation.createConversation({ modelId: "missing-model" }, { accountId: ACCOUNT }),
    (error) => error.code === "invalid_request" && error.status === 400,
  );
  await assert.rejects(
    h.conversation.createConversation({ modelId: "chat-retired" }, { accountId: ACCOUNT }),
    (error) => error.code === "forbidden" && error.status === 403,
  );
  await assert.rejects(
    h.conversation.renameConversation(created.conversationId, { modelId: "missing-model" }, { accountId: ACCOUNT }),
    (error) => error.code === "invalid_request" && error.status === 400,
  );

  // A conversation whose stored model later becomes disabled must not silently
  // fall back to the instance default.
  const pinned = await h.conversation.createConversation({ modelId: "chat-small" }, { accountId: ACCOUNT });
  const disabledDocument = registryDocument({ small: { enabled: false } });
  disabledDocument.defaultModelId = "chat-vision";
  const disabledRegistry = createModelRegistry({ env: {}, document: disabledDocument });
  const strictConversation = createConversationService({
    conversationStore: h.conversationStore,
    memoryStore: h.memoryStore,
    ask: h.ask,
    now: () => new Date(NOW),
    modelRegistry: disabledRegistry,
    logger: { warn() {} },
  });
  await assert.rejects(
    strictConversation.appendMessage(
      pinned.conversationId,
      { content: "must not run" },
      { accountId: ACCOUNT },
    ),
    (error) => error.code === "forbidden" && error.status === 403,
  );

  // Disabled models cannot be selected explicitly either.
  await assert.rejects(
    h.conversation.renameConversation(created.conversationId, { modelId: "chat-retired" }, { accountId: ACCOUNT }),
    (error) => error.code === "forbidden" && error.status === 403,
  );
});

test("AGT-126 output cap follows the selected model instead of the global constant", async (t) => {
  const h = await harness(t);
  const created = await h.conversation.createConversation({ modelId: "chat-long" }, { accountId: ACCOUNT });

  await assert.rejects(
    h.conversation.appendMessage(
      created.conversationId,
      { content: "too many output tokens", maxOutputTokens: 3000 },
      { accountId: ACCOUNT },
    ),
    (error) => error.code === "invalid_request" && error.status === 400,
  );

  const run = await h.conversation.appendMessage(
    created.conversationId,
    { content: "default output cap" },
    { accountId: ACCOUNT },
  );
  await waitForRun(h.ask, run.runId);
  await waitForSettled(h, created.conversationId);
  assert.equal((await metaOf(h.askStore, run.runId)).maxOutputTokens, 2048);
});

test("AGT-126 the Pi runtime port assembles the selected model instead of the process default", async () => {
  const registry = registryFrom();
  const descriptor = registry.resolve("chat-vision");
  const calls = [];
  const module = {
    loadConfig() {
      throw new Error("selected runs must not fall back to process environment configuration");
    },
    async createAgentRuntime(options) {
      calls.push(options);
      return {
        async run(_prompt, { onEvent } = {}) {
          onEvent?.({ type: "text_delta", delta: "ok" });
          return {
            status: "succeeded",
            text: "ok",
            model: { providerId: options.config.providerId, modelId: options.config.modelId },
            usage: { input: 3, output: 2, total: 5 },
            toolCalls: [],
          };
        },
        dispose() {},
      };
    },
  };
  const port = createAgt027RuntimePort({ module, env: {} });
  const result = await port.runAgent({
    systemPrompt: "system",
    prompt: "hello",
    customTools: [],
    limits: { maxToolCalls: 3 },
    model: descriptor,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].config.modelId, "vision-model");
  assert.equal(calls[0].config.providerId, "primary");
  assert.equal(calls[0].config.baseUrl, PRIMARY_URL);
  assert.equal(calls[0].config.apiKey, SECRET_PRIMARY);
  assert.equal(calls[0].config.maxToolCalls, 3);
  assert.equal(result.status, "completed");
  assert.equal(result.usage.modelId, "vision-model");
});

test("AGT-126 keys and provider addresses never reach responses, events, run records or logs", async (t) => {
  const h = await harness(t);
  const created = await h.conversation.createConversation({ modelId: "chat-vision" }, { accountId: ACCOUNT });
  const run = await h.conversation.appendMessage(
    created.conversationId,
    { content: "secret containment" },
    { accountId: ACCOUNT },
  );
  await waitForRun(h.ask, run.runId);
  await waitForSettled(h, created.conversationId);

  const publicPayload = JSON.stringify(
    await h.conversation.listModels({ accountId: ACCOUNT }),
  );
  const eventsFile = await readFile(join(h.stateDir, "ask", ACCOUNT, run.runId, "events.jsonl"), "utf8");
  const runFile = await readFile(join(h.stateDir, "ask", ACCOUNT, run.runId, "run.json"), "utf8");
  const conversationFile = await readFile(
    join(h.stateDir, "conversations", ACCOUNT, created.conversationId, "conversation.json"),
    "utf8",
  );
  const all = [publicPayload, eventsFile, runFile, conversationFile, h.warnings.join("\n")].join("\n");
  for (const secret of [SECRET_PRIMARY, SECRET_SECONDARY, PRIMARY_URL, SECONDARY_URL]) {
    assert.equal(all.includes(secret), false, `secret leaked into durable evidence: ${secret}`);
  }
});

test("AGT-126 GET /v1/models is delegated by the owner gateway for browser and ticket clients", async (t) => {
  const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
  const forwarded = [];
  const gateway = createOwnerGateway({
    config,
    authorize: async () => ({ status: 401 }),
    requestAgent: async ({ path, method, headers }) => {
      forwarded.push({ path, method, headers });
      return { status: 200, data: Buffer.from(JSON.stringify({ ok: true, data: { models: [] } })) };
    },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const cookie = `${OAUTH_SESSION_COOKIE}=${"S".repeat(43)}`;
  const response = await fetch(`${base}/v1/models`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(forwarded.at(-1).path, "/v1/models");
  assert.equal(forwarded.at(-1).method, "GET");
  assert.equal(forwarded.at(-1).headers.cookie, cookie);
  assert.equal(forwarded.at(-1).headers.authorization, undefined);

  const ticket = `Bearer ${"a".repeat(43)}.${"b".repeat(43)}.${"c".repeat(43)}`;
  const ticketResponse = await fetch(`${base}/v1/models`, { headers: { authorization: ticket } });
  assert.equal(ticketResponse.status, 200);
  assert.equal(forwarded.at(-1).path, "/v1/models");
  assert.equal(forwarded.at(-1).headers.authorization, ticket);
});

test("AGT-126 GET /v1/models requires conversation identity and returns the public list", async (t) => {
  const h = await harness(t);
  const controller = createApiController({
    scheduler: { async listSchedules() { return []; } },
    conversation: h.conversation,
    instanceAuth: {
      async authenticate(authorization) {
        if (authorization !== "Bearer header.payload.signature") return { ok: false, status: 401 };
        return { ok: true, accountId: ACCOUNT };
      },
    },
    now: () => new Date(NOW),
    logger: {},
  });

  await assert.rejects(
    controller.listModels({ headers: {} }),
    (error) => error.code === "unauthenticated" && error.status === 401,
  );

  const result = await controller.listModels({
    headers: { authorization: "Bearer header.payload.signature" },
  });
  assert.equal(result.defaultModelId, "chat-small");
  assert.deepEqual(result.models.map((entry) => entry.modelId), ["chat-small", "chat-vision", "chat-long"]);
  const serialized = JSON.stringify(result);
  for (const secret of [SECRET_PRIMARY, SECRET_SECONDARY, PRIMARY_URL, SECONDARY_URL, "apiKey"]) {
    assert.equal(serialized.includes(secret), false, `model list leaked ${secret}`);
  }

  const router = createApiRouter({ controller });
  const dispatched = await router.dispatch({
    method: "GET",
    pathname: "/v1/models",
    headers: { authorization: "Bearer header.payload.signature" },
  });
  assert.equal(dispatched.status, 200);
  assert.equal(dispatched.body.data.defaultModelId, "chat-small");
});

test("rejecting an oversized first turn leaves the conversation untouched for a valid retry", async (t) => {
  const h = await harness(t);
  const who = { accountId: ACCOUNT };
  const { conversationId } = await h.conversation.createConversation({ modelId: "chat-long" }, who);
  const read = () => h.conversationStore.getConversation(ACCOUNT, conversationId);
  const before = await read();
  const clientRequestId = "retry-after-rejection";

  await assert.rejects(
    h.conversation.appendMessage(conversationId, { content: "拒绝".repeat(4200), clientRequestId }, who),
    (error) => error.status === 422,
  );
  assert.deepEqual(await read(), before);
  assert.deepEqual((await h.conversationStore.readMessages(ACCOUNT, conversationId)).messages, []);
  assert.equal(h.runtime.calls.length, 0);

  const accepted = await h.conversation.appendMessage(conversationId, { content: "缩短后的问题", clientRequestId }, who);
  await waitForRun(h.ask, accepted.runId);
  await waitForSettled(h, conversationId);
  assert.equal((await read()).title, "缩短后的问题");
  assert.equal(h.runtime.calls.length, 1);
});
