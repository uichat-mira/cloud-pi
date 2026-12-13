/**
 * AGT-135: persistent model administration, hot reload and secret containment.
 *
 * Real registry persistence, conversation/memory stores, Ask service and the
 * HTTP controller/router are exercised. The model runtime is deterministic.
 */
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createApiController } from "../src/api/controller.mjs";
import { createApiRouter } from "../src/api/router.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { ConfigError } from "../src/config.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createModelRegistry } from "../src/models/registry.mjs";
import { createOwnerGateway, loadOwnerGatewayConfig } from "../src/api/owner-gateway.mjs";
import { OAUTH_CSRF_COOKIE, OAUTH_SESSION_COOKIE } from "../src/mira/oauth.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const NOW = new Date("2026-12-13T12:00:00.000Z");
const ACCOUNT = "acct_model_admin";
const OTHER = "acct_not_owner";
const OWNER_TOKEN = "Bearer aaaa.bbbb.cccc";
const OTHER_TOKEN = "Bearer dddd.eeee.ffff";
const SECRET_ONE = "secret-admin-key-one-do-not-leak";
const SECRET_TWO = "secret-admin-key-two-do-not-leak";
const BASE_ONE = "https://llm-admin-one.example.internal/v1";
const BASE_TWO = "https://llm-admin-two.example.internal/v1";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt135-"));
  useTempDir(t, dir);
  return dir;
}

function fakeRuntime() {
  const calls = [];
  return {
    calls,
    model: { providerId: "fake", modelId: "fake" },
    async run(prompt, { model, onEvent } = {}) {
      calls.push({ prompt, model });
      const text = `answered-by:${model?.id ?? "default"}`;
      onEvent?.({ type: "text_delta", delta: text });
      return {
        status: "succeeded",
        text,
        stopReason: "stop",
        durationMs: 1,
        usage: { input: 5, output: 1 },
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
  throw new Error(`run did not settle: ${JSON.stringify(last)}`);
}

async function harness(t) {
  const dir = await tempDir(t);
  const stateDir = join(dir, "state");
  const env = {};
  const now = () => new Date(NOW);
  const registry = createModelRegistry({ env, stateDir });
  const conversationStore = createConversationStore({ stateDir, env, now });
  const memoryStore = createMemoryStore({ stateDir, env, now });
  const runtime = fakeRuntime();
  const ask = createAskService({
    store: createAskStore({ stateDir, env, now }),
    runtime,
    now,
    quota: false,
    logger: { warn() {} },
  });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask,
    now,
    modelRegistry: registry,
    logger: { warn() {} },
  });
  const controller = createApiController({
    scheduler: { async listSchedules() { return []; } },
    conversation,
    instanceAuth: {
      async authenticate(authorization) {
        if (authorization === OWNER_TOKEN) return { ok: true, accountId: ACCOUNT };
        if (authorization === OTHER_TOKEN) return { ok: true, accountId: OTHER };
        return { ok: false, status: 401 };
      },
    },
    ownerAccountId: ACCOUNT,
    now,
    logger: {},
  });
  return {
    dir,
    stateDir,
    registry,
    conversationStore,
    conversation,
    ask,
    runtime,
    controller,
    router: createApiRouter({ controller }),
  };
}

function createBody(overrides = {}) {
  return {
    id: "admin-small",
    name: "Admin Small",
    provider: "admin-primary",
    modelId: "small-upstream",
    baseUrl: BASE_ONE,
    apiKey: SECRET_ONE,
    contextWindow: 32_768,
    maxOutputTokens: 4_096,
    ...overrides,
  };
}

test("AGT-135 models.json is the startup source, 0600, and survives restart", async (t) => {
  const h = await harness(t);
  const created = await h.registry.createModel(createBody());
  assert.equal(created.id, "admin-small");
  assert.equal(created.hasApiKey, true);
  assert.equal(created.isDefault, true);
  assert.equal(h.registry.defaultModelId, "admin-small");

  const file = join(h.stateDir, "models.json");
  const mode = (await stat(file)).mode & 0o777;
  assert.equal(mode, 0o600);
  const stored = await readFile(file, "utf8");
  assert.equal(stored.includes(SECRET_ONE), true, "server-only file may hold the key");
  assert.equal(stored.includes(BASE_ONE), true, "server-only file may hold the address");

  // The public/admin projections never include the key, key env name or address.
  const admin = JSON.stringify(h.registry.listAdmin());
  const publicList = JSON.stringify(h.registry.listPublic());
  for (const secret of [SECRET_ONE, BASE_ONE, "apiKeyEnv"]) {
    assert.equal(admin.includes(secret), false, `admin projection leaked ${secret}`);
    assert.equal(publicList.includes(secret), false, `public projection leaked ${secret}`);
  }

  const restarted = createModelRegistry({ env: {}, stateDir: h.stateDir });
  assert.equal(restarted.defaultModelId, "admin-small");
  assert.deepEqual(restarted.listAdmin(), h.registry.listAdmin());
  assert.equal(restarted.resolve("admin-small").apiKey, SECRET_ONE);

  // Even a fallback environment cannot override the persisted state file.
  const withLegacy = createModelRegistry({
    env: {
      CLOUD_PI_MODEL_BASE_URL: BASE_TWO,
      CLOUD_PI_MODEL_API_KEY: SECRET_TWO,
      CLOUD_PI_MODEL_ID: "legacy-model",
    },
    stateDir: h.stateDir,
  });
  assert.equal(withLegacy.defaultModelId, "admin-small");
});

test("AGT-135 a damaged models.json refuses startup with field-level errors", async (t) => {
  const dir = await tempDir(t);
  const stateDir = join(dir, "state");
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, "models.json");
  await writeFile(path, "{ not json", "utf8");
  await chmod(path, 0o600);
  assert.throws(
    () => createModelRegistry({ env: {}, stateDir }),
    (error) => error instanceof ConfigError && error.fields.includes("models.json"),
  );

  await writeFile(
    path,
    JSON.stringify({
      defaultModelId: "broken",
      models: [
        {
          id: "broken",
          provider: "p",
          modelId: "m",
          baseUrl: "https://user:password@llm.example/v1",
          apiKey: SECRET_ONE,
        },
      ],
    }),
    "utf8",
  );
  assert.throws(
    () => createModelRegistry({ env: {}, stateDir }),
    (error) =>
      error instanceof ConfigError &&
      error.fields.some((field) => field === "models[0].baseUrl") &&
      error.message.includes("models[0].baseUrl"),
  );
});

test("AGT-135 admin API writes are owner-only, hot-effective and enforced by constraints", async (t) => {
  const h = await harness(t);

  const otherWrite = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models",
    headers: { authorization: OTHER_TOKEN },
    body: createBody(),
  });
  assert.equal(otherWrite.status, 403);

  const created = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models",
    headers: { authorization: OWNER_TOKEN },
    body: createBody(),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.data.model.id, "admin-small");
  assert.equal(created.body.data.model.hasApiKey, true);
  assert.equal(JSON.stringify(created.body).includes(SECRET_ONE), false);
  assert.equal(JSON.stringify(created.body).includes(BASE_ONE), false);

  const duplicate = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models",
    headers: { authorization: OWNER_TOKEN },
    body: createBody({ name: "duplicate" }),
  });
  assert.equal(duplicate.status, 409);

  const invalidUrl = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models",
    headers: { authorization: OWNER_TOKEN },
    body: createBody({ id: "bad-url", baseUrl: "https://user:pass@llm.example/v1" }),
  });
  assert.equal(invalidUrl.status, 400);
  assert.equal(invalidUrl.body.error.fields.includes("models[1].baseUrl"), true);

  const adminList = await h.router.dispatch({
    method: "GET",
    pathname: "/v1/models",
    query: { includeDisabled: "1" },
    headers: { authorization: OWNER_TOKEN },
  });
  assert.equal(adminList.status, 200);
  assert.equal(adminList.body.data.models.some((model) => model.id === "admin-small"), true);
  assert.equal(JSON.stringify(adminList.body).includes(SECRET_ONE), false);
  assert.equal(JSON.stringify(adminList.body).includes(BASE_ONE), false);

  const otherList = await h.router.dispatch({
    method: "GET",
    pathname: "/v1/models",
    query: { includeDisabled: "1" },
    headers: { authorization: OTHER_TOKEN },
  });
  assert.equal(otherList.status, 403);

  // The new model is immediately selectable, without a restart.
  const conversation = await h.conversation.createConversation(
    { modelId: "admin-small" },
    { accountId: ACCOUNT },
  );
  const run = await h.conversation.appendMessage(
    conversation.conversationId,
    { content: "use the new model" },
    { accountId: ACCOUNT },
  );
  const finished = await waitForRun(h.ask, run.runId);
  assert.equal(finished.model, "admin-small");
  assert.equal(h.runtime.calls.at(-1).model.id, "admin-small");

  // Durable run evidence from an admin-created model stays secret-free.
  const events = await readFile(join(h.stateDir, "ask", ACCOUNT, run.runId, "events.jsonl"), "utf8");
  const runRecord = await readFile(join(h.stateDir, "ask", ACCOUNT, run.runId, "run.json"), "utf8");
  const conversationRecord = await readFile(
    join(h.stateDir, "conversations", ACCOUNT, conversation.conversationId, "conversation.json"),
    "utf8",
  );
  for (const secret of [SECRET_ONE, SECRET_TWO, BASE_ONE, BASE_TWO, "apiKeyEnv"]) {
    for (const surface of [events, runRecord, conversationRecord]) {
      assert.equal(surface.includes(secret), false, `admin model secret leaked into durable evidence: ${secret}`);
    }
  }

  // Updating the key is effective for the next run and never readable back.
  const updated = await h.router.dispatch({
    method: "PATCH",
    pathname: "/v1/models/admin-small",
    headers: { authorization: OWNER_TOKEN },
    body: { name: "Admin Small v2", apiKey: SECRET_TWO, maxOutputTokens: 3_000 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.model.name, "Admin Small v2");
  assert.equal(updated.body.data.model.hasApiKey, true);
  assert.equal(JSON.stringify(updated.body).includes(SECRET_TWO), false);
  assert.equal(h.registry.resolve("admin-small").apiKey, SECRET_TWO);

  // Default cannot be disabled or deleted until another model is designated.
  const disableDefault = await h.router.dispatch({
    method: "PATCH",
    pathname: "/v1/models/admin-small",
    headers: { authorization: OWNER_TOKEN },
    body: { enabled: false },
  });
  assert.equal(disableDefault.status, 409);
  const deleteDefault = await h.router.dispatch({
    method: "DELETE",
    pathname: "/v1/models/admin-small",
    headers: { authorization: OWNER_TOKEN },
  });
  assert.equal(deleteDefault.status, 409);

  const second = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models",
    headers: { authorization: OWNER_TOKEN },
    body: createBody({
      id: "admin-vision",
      name: "Admin Vision",
      provider: "admin-secondary",
      modelId: "vision-upstream",
      baseUrl: BASE_TWO,
      apiKey: SECRET_ONE,
      supportsVision: true,
    }),
  });
  assert.equal(second.status, 201);

  const makeDefault = await h.router.dispatch({
    method: "PATCH",
    pathname: "/v1/models/admin-vision",
    headers: { authorization: OWNER_TOKEN },
    body: { default: true },
  });
  assert.equal(makeDefault.status, 200);
  assert.equal(makeDefault.body.data.model.isDefault, true);
  assert.equal(h.registry.defaultModelId, "admin-vision");

  // A conversation pinned to a non-default model makes deletion an explicit conflict.
  const pinned = await h.conversation.createConversation(
    { modelId: "admin-small" },
    { accountId: ACCOUNT },
  );
  const stillReferenced = await h.router.dispatch({
    method: "DELETE",
    pathname: "/v1/models/admin-small",
    headers: { authorization: OWNER_TOKEN },
  });
  assert.equal(stillReferenced.status, 409);
  assert.match(stillReferenced.body.error.message, /conversation/);

  // Disabling a non-default model is allowed; existing conversations then refuse
  // explicitly instead of silently reverting to the default.
  const disabled = await h.router.dispatch({
    method: "PATCH",
    pathname: "/v1/models/admin-small",
    headers: { authorization: OWNER_TOKEN },
    body: { enabled: false },
  });
  assert.equal(disabled.status, 200);
  await assert.rejects(
    h.conversation.appendMessage(
      pinned.conversationId,
      { content: "must not fall back" },
      { accountId: ACCOUNT },
    ),
    (error) => error.code === "forbidden" && error.status === 403,
  );

  // Removing every reference lets the disabled model be deleted.
  await h.conversation.deleteConversation(pinned.conversationId, {}, { accountId: ACCOUNT });
  await h.conversation.deleteConversation(conversation.conversationId, {}, { accountId: ACCOUNT });
  const deleted = await h.router.dispatch({
    method: "DELETE",
    pathname: "/v1/models/admin-small",
    headers: { authorization: OWNER_TOKEN },
  });
  assert.equal(deleted.status, 204);
  assert.equal(h.registry.listAdmin().some((model) => model.id === "admin-small"), false);
});

test("AGT-135 only enabled public models are selectable after disable, defaults persist", async (t) => {
  const h = await harness(t);
  await h.registry.createModel(createBody());
  await h.registry.createModel(
    createBody({
      id: "admin-second",
      provider: "admin-second",
      modelId: "second-upstream",
      baseUrl: BASE_TWO,
      apiKey: SECRET_TWO,
    }),
  );
  await h.registry.updateModel("admin-second", { default: true });
  await h.registry.updateModel("admin-small", { enabled: false });

  assert.deepEqual(h.registry.listPublic().map((model) => model.modelId), ["admin-second"]);
  assert.throws(
    () => h.registry.resolve("admin-small"),
    (error) => error.code === "model_disabled",
  );

  const restarted = createModelRegistry({ env: {}, stateDir: h.stateDir });
  assert.equal(restarted.defaultModelId, "admin-second");
  assert.deepEqual(restarted.listPublic().map((model) => model.modelId), ["admin-second"]);
  assert.equal(restarted.listAdmin().find((model) => model.id === "admin-small").enabled, false);
});

test("AGT-135 the owner gateway exposes model administration routes without inventing auth", async (t) => {
  const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
  const forwarded = [];
  const gateway = createOwnerGateway({
    config,
    authorize: async () => ({ status: 401 }),
    requestAgent: async ({ path, method, headers, body }) => {
      forwarded.push({ path, method, headers, body: body?.toString("utf8") });
      return { status: 200, data: Buffer.from(JSON.stringify({ ok: true, data: {} })) };
    },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const cookie = `${OAUTH_SESSION_COOKIE}=${"S".repeat(43)}; ${OAUTH_CSRF_COOKIE}=${"C".repeat(43)}`;
  const writeHeaders = {
    cookie,
    origin: config.publicOrigin,
    "x-csrf-token": "C".repeat(43),
    "content-type": "application/json",
  };

  const created = await fetch(`${base}/v1/models`, {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify(createBody()),
  });
  assert.equal(created.status, 200);
  assert.equal(forwarded.at(-1).path, "/v1/models");
  assert.equal(forwarded.at(-1).method, "POST");
  assert.equal(forwarded.at(-1).headers.cookie, cookie);
  assert.equal(forwarded.at(-1).headers["x-cloud-account-id"], undefined);

  const listed = await fetch(`${base}/v1/models?includeDisabled=1`, { headers: { cookie } });
  assert.equal(listed.status, 200);
  assert.equal(forwarded.at(-1).path, "/v1/models?includeDisabled=1");

  const updated = await fetch(`${base}/v1/models/admin-small`, {
    method: "PATCH",
    headers: writeHeaders,
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(updated.status, 200);
  assert.equal(forwarded.at(-1).path, "/v1/models/admin-small");
  assert.equal(forwarded.at(-1).method, "PATCH");

  const removed = await fetch(`${base}/v1/models/admin-small`, {
    method: "DELETE",
    headers: writeHeaders,
  });
  assert.equal(removed.status, 200);
  assert.equal(forwarded.at(-1).method, "DELETE");

  // Encoded separators and unsupported model subpaths never reach the API.
  const before = forwarded.length;
  assert.equal((await fetch(`${base}/v1/models/%2e%2e`, { method: "DELETE", headers: writeHeaders })).status, 404);
  assert.equal((await fetch(`${base}/v1/models/admin-small/extra`, { method: "PATCH", headers: writeHeaders })).status, 404);
  assert.equal(forwarded.length, before);
});
