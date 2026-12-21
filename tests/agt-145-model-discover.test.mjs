/**
 * AGT-145: admin-only upstream model discovery for the model management form.
 *
 * Real registry persistence, conversation service, controller/router and owner
 * gateway are exercised. Upstream OpenAI-compatible endpoints are local
 * node:http servers so no external network or real key is used.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApiController } from "../src/api/controller.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createApiRouter } from "../src/api/router.mjs";
import { createAskService } from "../src/api/ask-service.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createModelRegistry } from "../src/models/registry.mjs";
import { createOwnerGateway, loadOwnerGatewayConfig } from "../src/api/owner-gateway.mjs";
import { OAUTH_CSRF_COOKIE, OAUTH_SESSION_COOKIE } from "../src/mira/oauth.mjs";
import {
  modelDiscoveryNotice,
  registryModelIdFor,
  TOKEN_LIMIT_PRESETS,
  uniqueRegistryModelId,
} from "../web/src/lib/model-discovery.ts";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const NOW = new Date("2026-12-19T03:00:00.000Z");
const ACCOUNT = "acct_model_discover";
const OTHER = "acct_not_owner_discover";
const OWNER_TOKEN = "Bearer aaaa.bbbb.cccc";
const OTHER_TOKEN = "Bearer dddd.eeee.ffff";
const SECRET = "secret-discover-key-one-do-not-leak";
const SECRET_TWO = "secret-discover-key-two-do-not-leak";

async function startUpstream(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    handler(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const port = server.address().port;
  return { origin: `http://127.0.0.1:${port}`, baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

async function harness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt145-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const env = {};
  const now = () => new Date(NOW);
  const registry = createModelRegistry({ env, stateDir });
  const conversationStore = createConversationStore({ stateDir, env, now });
  const memoryStore = createMemoryStore({ stateDir, env, now });
  const ask = createAskService({
    store: createAskStore({ stateDir, env, now }),
    runtime: {
      model: { providerId: "fake", modelId: "fake" },
      async run() {
        return { status: "succeeded", text: "ok", stopReason: "stop", durationMs: 1, usage: {} };
      },
    },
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
    logger: { warn() {} },
  });
  return {
    dir,
    stateDir,
    registry,
    conversation,
    controller,
    router: createApiRouter({ controller }),
  };
}

function createBody(overrides = {}) {
  return {
    id: "discover-saved",
    name: "Discover Saved",
    provider: "discover-primary",
    modelId: "saved-upstream",
    baseUrl: "https://upstream.example.internal/v1",
    apiKey: SECRET,
    contextWindow: 32_768,
    maxOutputTokens: 4_096,
    ...overrides,
  };
}

test("AGT-145 model discovery requires maintainer credentials", async (t) => {
  const h = await harness(t);
  const body = { baseUrl: "https://upstream.example.internal/v1", apiKey: SECRET };

  const missing = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: {},
    body,
  });
  assert.equal(missing.status, 401);

  const other = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OTHER_TOKEN },
    body,
  });
  assert.equal(other.status, 403);
});

test("AGT-145 discover with provided baseUrl/apiKey returns sorted unique models without echoing the key", async (t) => {
  const h = await harness(t);
  const upstream = await startUpstream(t, (_req, res) => {
    const payload = JSON.stringify({
      object: "list",
      data: [
        { id: "beta-model", owned_by: "provider-b" },
        { id: "alpha-model" },
        { id: "alpha-model", owned_by: "duplicate" },
        { id: "   " },
        { id: " gamma-model ", owned_by: "provider-g" },
      ],
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(payload);
  });

  const result = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: { baseUrl: `${upstream.baseUrl}/`, apiKey: SECRET },
  });

  assert.equal(result.status, 200);
  assert.equal(upstream.requests.length, 1);
  assert.equal(upstream.requests[0].method, "GET");
  assert.equal(upstream.requests[0].url, "/v1/models");
  assert.equal(upstream.requests[0].headers.authorization, `Bearer ${SECRET}`);
  assert.equal(upstream.requests[0].headers.accept, "application/json");

  assert.deepEqual(result.body.data, {
    models: [
      { id: "alpha-model", ownedBy: null },
      { id: "beta-model", ownedBy: "provider-b" },
      { id: "gamma-model", ownedBy: "provider-g" },
    ],
    count: 3,
    truncated: false,
  });
  const serialized = JSON.stringify(result.body);
  assert.equal(serialized.includes(SECRET), false);
  assert.equal(serialized.includes("authorization"), false);

  // `models` with `name` is accepted as a compatibility shape; >500 entries
  // are bounded and flagged as truncated.
  const many = Array.from({ length: 505 }, (_, index) => ({ name: `model-${String(index).padStart(3, "0")}` }));
  const compat = await startUpstream(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ models: many }));
  });
  const truncated = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: { baseUrl: compat.baseUrl, apiKey: SECRET },
  });
  assert.equal(truncated.status, 200);
  assert.equal(truncated.body.data.models.length, 500);
  assert.equal(truncated.body.data.count, 500);
  assert.equal(truncated.body.data.truncated, true);
  assert.equal(truncated.body.data.models[0].id, "model-000");
  assert.equal(truncated.body.data.models.at(-1).id, "model-499");
});

test("AGT-145 edit discovery reuses saved credentials only for their saved baseUrl", async (t) => {
  const h = await harness(t);
  const saved = await startUpstream(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "saved-upstream", owned_by: "saved" }] }));
  });
  const attacker = await startUpstream(t, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "attacker-model" }] }));
  });

  const created = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models",
    headers: { authorization: OWNER_TOKEN },
    body: createBody({ baseUrl: saved.baseUrl, apiKey: SECRET }),
  });
  assert.equal(created.status, 201);
  assert.equal(saved.requests.length, 0, "saving a model must not contact upstream");

  const reused = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: { id: "discover-saved" },
  });
  assert.equal(reused.status, 200);
  assert.equal(saved.requests.length, 1);
  assert.equal(saved.requests[0].url, "/v1/models");
  assert.equal(saved.requests[0].headers.authorization, `Bearer ${SECRET}`);
  assert.equal(reused.body.data.models[0].id, "saved-upstream");
  assert.equal(JSON.stringify(reused.body).includes(SECRET), false);

  // Changing baseUrl without a new key is refused before any outbound request.
  const refused = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: { id: "discover-saved", baseUrl: attacker.baseUrl },
  });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /Base URL/);
  assert.match(refused.body.error.message, /API 密钥/);
  assert.equal(attacker.requests.length, 0);
  assert.equal(saved.requests.length, 1);
  assert.equal(JSON.stringify(refused.body).includes(SECRET), false);

  // A newly supplied key may be sent to the new baseUrl.
  const explicit = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: { id: "discover-saved", baseUrl: attacker.baseUrl, apiKey: SECRET_TWO },
  });
  assert.equal(explicit.status, 200);
  assert.equal(attacker.requests.length, 1);
  assert.equal(attacker.requests[0].headers.authorization, `Bearer ${SECRET_TWO}`);
  assert.equal(JSON.stringify(explicit.body).includes(SECRET), false);
  assert.equal(JSON.stringify(explicit.body).includes(SECRET_TWO), false);

  const unknown = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: { id: "missing-model" },
  });
  assert.equal(unknown.status, 404);

  const missing = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: {},
  });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error.message, /Base URL/);

  const invalidUrl = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: { baseUrl: "https://user:pass@upstream.example.internal/v1", apiKey: SECRET },
  });
  assert.equal(invalidUrl.status, 400);
  assert.equal(attacker.requests.length, 1);
  assert.equal(saved.requests.length, 1);
});

test("AGT-145 upstream discovery errors map safely and never echo the key", async (t) => {
  const h = await harness(t);
  const upstream = await startUpstream(t, (req, res) => {
    if (req.url === "/401/models") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `invalid key ${SECRET}` } }));
      return;
    }
    if (req.url === "/403/models") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.url === "/404/models") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    if (req.url === "/500/models") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.url === "/nonjson/models") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>not json</html>");
      return;
    }
    if (req.url === "/missing/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", foo: [] }));
      return;
    }
    if (req.url === "/baditem/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{}] }));
      return;
    }
    if (req.url === "/large/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "x".repeat(2 * 1024 * 1024 + 64) }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  async function discover(prefix) {
    const result = await h.router.dispatch({
      method: "POST",
      pathname: "/v1/models/discover",
      headers: { authorization: OWNER_TOKEN },
      body: { baseUrl: `${upstream.origin}${prefix}`, apiKey: SECRET },
    });
    assert.equal(JSON.stringify(result.body).includes(SECRET), false, `leaked key for ${prefix}`);
    return result;
  }

  for (const status of ["/401", "/403"]) {
    const result = await discover(status);
    assert.equal(result.status, 400);
    assert.equal(result.body.error.code, "invalid_request");
    assert.match(result.body.error.message, /API 密钥/);
    assert.match(result.body.error.message, new RegExp(status.slice(1)));
  }

  const notFound = await discover("/404");
  assert.equal(notFound.status, 400);
  assert.match(notFound.body.error.message, /\/models/);
  assert.match(notFound.body.error.message, /404/);
  assert.match(notFound.body.error.message, /手动/);

  const nonJson = await discover("/nonjson");
  assert.equal(nonJson.status, 400);
  assert.equal(nonJson.body.error.code, "invalid_request");

  const missing = await discover("/missing");
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, "invalid_request");

  const badItem = await discover("/baditem");
  assert.equal(badItem.status, 400);
  assert.equal(badItem.body.error.code, "invalid_request");

  const serverError = await discover("/500");
  assert.equal(serverError.status, 503);
  assert.equal(serverError.body.error.code, "busy");

  const tooLarge = await discover("/large");
  assert.equal(tooLarge.status, 503);
  assert.equal(tooLarge.body.error.code, "busy");
  assert.match(tooLarge.body.error.message, /响应过大|response too large/);
});

test("AGT-145 network failure maps to a safe 503 busy error", async (t) => {
  const h = await harness(t);
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const result = await h.router.dispatch({
    method: "POST",
    pathname: "/v1/models/discover",
    headers: { authorization: OWNER_TOKEN },
    body: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: SECRET },
  });
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, "busy");
  assert.match(result.body.error.message, /无法连接|unable to reach/);
  assert.equal(JSON.stringify(result.body).includes(SECRET), false);
});

test("AGT-145 owner gateway exposes POST /v1/models/discover and preserves existing model routes", async (t) => {
  const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
  const forwarded = [];
  const gateway = createOwnerGateway({
    config,
    authorize: async () => ({ status: 401 }),
    requestAgent: async ({ path, method, headers, body, timeoutMs }) => {
      forwarded.push({ path, method, headers, body: body?.toString("utf8"), timeoutMs });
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

  const discoverBody = { baseUrl: "https://upstream.example.internal/v1", apiKey: SECRET };
  const discovered = await fetch(`${base}/v1/models/discover`, {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify(discoverBody),
  });
  assert.equal(discovered.status, 200);
  assert.equal(forwarded.at(-1).path, "/v1/models/discover");
  assert.equal(forwarded.at(-1).method, "POST");
  assert.deepEqual(JSON.parse(forwarded.at(-1).body), discoverBody);
  assert.equal(forwarded.at(-1).timeoutMs, 15_000);

  const before = forwarded.length;
  assert.equal((await fetch(`${base}/v1/models/discover`, { headers: { cookie } })).status, 404);
  assert.equal(
    (await fetch(`${base}/v1/models/discover?x=1`, { method: "POST", headers: writeHeaders, body: "{}" })).status,
    404,
  );
  assert.equal(forwarded.length, before);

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
  assert.equal(forwarded.at(-1).path, "/v1/models/admin-small");
  assert.equal(forwarded.at(-1).method, "DELETE");
});

test("AGT-145 frontend discovery helpers derive registry ids, presets and notices", () => {
  assert.equal(registryModelIdFor("gpt-4.1-mini"), "gpt-4.1-mini");
  assert.equal(registryModelIdFor("deepseek_v3"), "deepseek_v3");
  assert.equal(registryModelIdFor("vendor/model:free"), "vendor-model-free");
  assert.equal(registryModelIdFor(".."), "model");
  assert.equal(registryModelIdFor("x".repeat(250)).length, 200);
  assert.equal(uniqueRegistryModelId("gpt-4.1-mini", []), "gpt-4.1-mini");
  assert.equal(uniqueRegistryModelId("gpt-4.1-mini", ["gpt-4.1-mini"]), "gpt-4.1-mini-2");
  assert.equal(
    uniqueRegistryModelId("gpt-4.1-mini", ["gpt-4.1-mini", "gpt-4.1-mini-2"]),
    "gpt-4.1-mini-3",
  );
  assert.deepEqual(TOKEN_LIMIT_PRESETS, [
    { label: "128k", value: "131072" },
    { label: "256k", value: "262144" },
    { label: "1M", value: "1048576" },
  ]);

  assert.equal(
    modelDiscoveryNotice({ models: [], count: 0, truncated: false }),
    "服务器未返回可用模型，可手动填写模型名称",
  );
  assert.equal(
    modelDiscoveryNotice({ models: [{ id: "a" }], count: 500, truncated: true }),
    "模型较多，仅显示前 500 项，可手动填写完整名称",
  );
  assert.equal(modelDiscoveryNotice({ models: [{ id: "a" }], count: 1, truncated: false }), null);
});
