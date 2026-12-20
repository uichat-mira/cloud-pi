/**
 * AGT-109: standard MCP 2026-07-28 endpoint over the existing Ask service.
 *
 * The HTTP server, Ask service/store and MCP adapter are the real modules. The
 * model runtime and the Cloud Auth verifiers are deterministic seams, so no
 * network, model credential or real account directory is required.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signWithKey } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { createManagementApi } from "../src/api/index.mjs";
import { createOwnerGateway, loadOwnerGatewayConfig } from "../src/api/owner-gateway.mjs";
import { loadMcpConfig, MCP_PROTOCOL_VERSION } from "../src/mcp/config.mjs";
import { verifyApplicationServiceCredential } from "../src/mcp/auth.mjs";
import { buildMcpServiceDeclaration, MCP_TOOL_NAMES } from "../src/mcp/declaration.mjs";
import { createAutoRuntime, createFakeAskStore } from "./helpers/ask-fixture.mjs";

const SESSION = "Bearer mcs_v1.abcdefgh12345678";
const ENV = Object.freeze({ CLOUD_AGENT_APP_ID: "app-test-instance" });
const CONFIG = loadMcpConfig(ENV);
const OFFICIAL_JWKS_URL = "https://cloud-auth.tomzlab.cn/.well-known/jwks.json";

test("AGT-109 defaults service credential verification to the official Cloud Auth JWKS", () => {
  assert.equal(CONFIG.jwksUrl, OFFICIAL_JWKS_URL);
  const overridden = loadMcpConfig({
    CLOUD_AGENT_APP_ID: "app-test-instance",
    CLOUD_AGENT_MCP_JWKS_URL: "https://auth.example.test/jwks",
  });
  assert.equal(overridden.jwksUrl, "https://auth.example.test/jwks");
});

function mcpBody(method, params = {}, id = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": { name: "agt-109-test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
}

async function startHarness(t, options = {}) {
  const store = options.store ?? createFakeAskStore();
  const scheduler = { async listSchedules() { return []; } };
  const api = createManagementApi({
    scheduler,
    host: "127.0.0.1",
    port: 0,
    env: options.env ?? ENV,
    ...(options.applicationIdentity ? { applicationIdentity: options.applicationIdentity } : {}),
    now: options.now,
    logger: { info() {}, warn() {} },
    shutdownTimeoutMs: 300,
    askStore: store,
    askRuntime: options.runtime ?? createAutoRuntime({ text: "hello" }),
    askQuota: false,
    askAccountId: options.askAccountId,
    mcpVerifySession: options.verifySession ?? (async (token) => {
      if (token === "mcs_v1.abcdefgh12345678") return { status: 200, accountId: "acct_a" };
      if (token === "mcs_v1.anotheraccount1") return { status: 200, accountId: "acct_b" };
      return { status: 401 };
    }),
    mcpVerifyServiceCredential: options.verifyServiceCredential,
    mcpAuthorizeAccount: options.authorizeAccount,
    mcpFetch: options.mcpFetch,
    mcpPageSize: options.pageSize,
    mcpToolTimeoutMs: options.toolTimeoutMs,
  });
  const address = await api.start();
  t.after(async () => {
    await api.stop().catch(() => {});
  });

  async function request(method, path, { headers = {}, body } = {}) {
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(10_000) };
    if (body !== undefined) {
      init.headers["content-type"] ??= "application/json";
      init.body = typeof body === "string" ? body : JSON.stringify(body);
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

  async function mcp(body, { token = SESSION, headers = {}, id } = {}) {
    const requestHeaders = {
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": body.method,
      ...(body.method === "tools/call" ? { "mcp-name": body.params?.name ?? id } : {}),
      ...(token === null ? {} : { authorization: token }),
      ...headers,
    };
    return await request("POST", "/mcp", { headers: requestHeaders, body });
  }

  return { api, store, address, request, mcp };
}

function decodeJwtSegment(segment) {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

function signServiceCredential({ payload, privateKey, kid = "kid-1" }) {
  const header = { alg: "EdDSA", typ: "JWT", kid };
  const encode = (value) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const signingInput = `${encode(header)}.${encode(payload)}`;
  const signature = signWithKey(null, Buffer.from(signingInput, "ascii"), privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

function credentialFixture(overrides = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const claims = {
    iss: "mira:cloud-auth",
    sub: "acct_service",
    device_id: "device-1",
    aud: CONFIG.resource,
    app_id: CONFIG.appId,
    service_id: "ask",
    resource: CONFIG.resource,
    scope: ["ask.read"],
    iat: 1_790_000_000,
    nbf: 1_790_000_000,
    exp: 1_790_000_300,
    ...overrides,
  };
  return {
    token: signServiceCredential({ payload: claims, privateKey }),
    jwks: { keys: [{ ...jwk, kid: "kid-1", alg: "EdDSA", use: "sig" }] },
    claims,
  };
}

test("AGT-109 unauthenticated MCP requests are a standard 401 with resource metadata", async (t) => {
  const harness = await startHarness(t);
  const discover = mcpBody("server/discover");

  const anonymous = await harness.mcp(discover, { token: null });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("www-authenticate"), /^Bearer /);
  assert.match(anonymous.headers.get("www-authenticate"), /resource_metadata="https:\/\/pi\.6260381\.xyz\/\.well-known\/oauth-protected-resource"/);
  assert.match(anonymous.headers.get("www-authenticate"), /scope="ask\.read"/);

  const metadata = await harness.request("GET", "/.well-known/oauth-protected-resource");
  assert.equal(metadata.status, 200);
  assert.equal(metadata.body.resource, CONFIG.resource);
  assert.deepEqual(metadata.body.scopes_supported, ["ask.read"]);
});

test("AGT-109 server/discover advertises 2026-07-28 stateless metadata", async (t) => {
  const harness = await startHarness(t);
  const response = await harness.mcp(mcpBody("server/discover"));
  assert.equal(response.status, 200);
  assert.equal(response.body.result.resultType, "complete");
  assert.deepEqual(response.body.result.supportedVersions, [MCP_PROTOCOL_VERSION]);
  assert.deepEqual(response.body.result.capabilities, { tools: { listChanged: false } });
  assert.equal(response.body.result._meta["io.modelcontextprotocol/serverInfo"].name, "mira-cloud-pi");
});

test("AGT-109 tools/list exposes ask with a valid input schema and supports pagination", async (t) => {
  const harness = await startHarness(t, { pageSize: 1 });
  const first = await harness.mcp(mcpBody("tools/list"));
  assert.equal(first.status, 200);
  assert.equal(first.body.result.tools.length, 1);
  assert.equal(first.body.result.tools[0].name, "ask");
  assert.equal(first.body.result.tools[0].inputSchema.type, "object");
  assert.equal(first.body.result.tools[0].inputSchema.required[0], "prompt");
  assert.equal(first.body.result.cacheScope, "private");
  assert.equal(typeof first.body.result.ttlMs, "number");
  assert.equal(typeof first.body.result.nextCursor, "string");

  const second = await harness.mcp(mcpBody("tools/list", { cursor: first.body.result.nextCursor }));
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.result.tools.map((tool) => tool.name), ["ask_status"]);
  assert.equal(second.body.result.nextCursor, undefined);
});

test("AGT-109 tools/call ask uses the existing service and never trusts an account argument", async (t) => {
  const harness = await startHarness(t);

  const call = mcpBody("tools/call", { name: "ask", arguments: { prompt: "hi" } });
  const response = await harness.mcp(call);
  assert.equal(response.status, 200);
  assert.equal(response.body.result.isError, false);
  const structured = response.body.result.structuredContent;
  assert.match(structured.runId, /^r-\d{8}T\d{6}-[a-z0-9]{6}$/);
  assert.equal(structured.answer, "hello");
  assert.equal(structured.finishReason, "stop");
  assert.deepEqual(structured.usage, { inputTokens: 1, outputTokens: 5, usageSource: "provider" });
  assert.equal(response.body.result.content[0].text, "hello");

  const statusCall = mcpBody("tools/call", { name: "ask_status", arguments: { runId: structured.runId } });
  const statusResponse = await harness.mcp(statusCall);
  assert.equal(statusResponse.body.result.isError, false);
  assert.equal(statusResponse.body.result.structuredContent.status, "done");

  const spoof = mcpBody("tools/call", {
    name: "ask",
    arguments: { prompt: "hi", accountId: "acct_other" },
  });
  const spoofResponse = await harness.mcp(spoof);
  assert.equal(spoofResponse.body.result.isError, true);
  assert.match(spoofResponse.body.result.content[0].text, /account is derived from the bearer credential/i);
  assert.equal(harness.store.runs.size, 1, "the spoofed argument must not create a second run");
});

test("AGT-109 another account cannot read a runId and sees no private answer", async (t) => {
  const harness = await startHarness(t);
  const created = await harness.mcp(mcpBody("tools/call", { name: "ask", arguments: { prompt: "private" } }));
  const runId = created.body.result.structuredContent.runId;

  const crossAccount = await harness.mcp(
    mcpBody("tools/call", { name: "ask_status", arguments: { runId } }),
    { token: "Bearer mcs_v1.anotheraccount1" },
  );
  assert.equal(crossAccount.status, 200);
  assert.equal(crossAccount.body.result.isError, true);
  assert.match(crossAccount.body.result.content[0].text, /404/);
  assert.equal(JSON.stringify(crossAccount.body).includes("hello"), false);
});

test("AGT-109 a failing runtime is a tool error with a runId, not a 500 crash", async (t) => {
  const failingRuntime = {
    model: { providerId: "fake", modelId: "fake-model" },
    async run() {
      throw new Error("model credentials are not configured");
    },
  };
  const harness = await startHarness(t, { runtime: failingRuntime });
  const response = await harness.mcp(mcpBody("tools/call", { name: "ask", arguments: { prompt: "hi" } }));
  assert.equal(response.status, 200);
  assert.equal(response.body.result.isError, true);
  const structured = response.body.result.structuredContent;
  assert.match(structured.runId, /^r-\d{8}T\d{6}-[a-z0-9]{6}$/);
  assert.match(response.body.result.content[0].text, /ended with status error/);
});

test("AGT-109 account authorization and credential scopes fail closed", async (t) => {
  const denied = await startHarness(t, {
    verifySession: async (token) => (
      token === "mcs_v1.abcdefgh12345678"
        ? { status: 200, accountId: "acct_a" }
        : { status: 200, accountId: token === "mcs_v1.deniedaccount1" ? "acct_denied" : "acct_other" }
    ),
    authorizeAccount: async (accountId) => accountId === "acct_a",
  });
  const valid = await denied.mcp(mcpBody("server/discover"));
  assert.equal(valid.status, 200);
  const forbidden = await denied.mcp(mcpBody("server/discover"), { token: "Bearer mcs_v1.unauthorized123" });
  assert.equal(forbidden.status, 403);
  assert.match(forbidden.headers.get("www-authenticate"), /insufficient_scope/);

  const deniedAgain = await denied.mcp(mcpBody("server/discover"), { token: "Bearer mcs_v1.deniedaccount1" });
  assert.equal(deniedAgain.status, 403);
  const serviceCredential = credentialFixture();
  const serviceHarness = await startHarness(t, {
    verifyServiceCredential: async (token) => {
      if (token !== serviceCredential.token) return { ok: false, status: 401 };
      return {
        ok: true,
        accountId: "acct_service",
        claims: serviceCredential.claims,
        authType: "service",
        challenge: "",
      };
    },
  });
  const accepted = await serviceHarness.mcp(mcpBody("server/discover"), {
    token: `Bearer ${serviceCredential.token}`,
  });
  assert.equal(accepted.status, 200);
});

test("AGT-109 protocol headers, body metadata and methods are validated", async (t) => {
  const harness = await startHarness(t);

  const missingVersion = await harness.request("POST", "/mcp", {
    headers: {
      authorization: SESSION,
      "mcp-method": "server/discover",
      "content-type": "application/json",
    },
    body: mcpBody("server/discover"),
  });
  assert.equal(missingVersion.status, 400);
  assert.equal(missingVersion.body.error.code, -32020);

  const mismatchedName = await harness.request("POST", "/mcp", {
    headers: {
      authorization: SESSION,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": "other",
      "content-type": "application/json",
    },
    body: mcpBody("tools/call", { name: "ask", arguments: { prompt: "x" } }),
  });
  assert.equal(mismatchedName.status, 400);
  assert.equal(mismatchedName.body.error.code, -32020);

  const missingMeta = await harness.request("POST", "/mcp", {
    headers: {
      authorization: SESSION,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": "server/discover",
      "content-type": "application/json",
    },
    body: { jsonrpc: "2.0", id: 7, method: "server/discover", params: {} },
  });
  assert.equal(missingMeta.status, 400);
  assert.equal(missingMeta.body.error.code, -32602);

  const unsupported = await harness.request("POST", "/mcp", {
    headers: {
      authorization: SESSION,
      "mcp-protocol-version": "2025-06-18",
      "mcp-method": "server/discover",
      "content-type": "application/json",
    },
    body: {
      ...mcpBody("server/discover"),
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2025-06-18",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
  });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.error.code, -32022);

  const unknownMethod = await harness.mcp(mcpBody("resources/list"));
  assert.equal(unknownMethod.status, 404);
  assert.equal(unknownMethod.body.error.code, -32601);

  const get = await harness.request("GET", "/mcp", { headers: { authorization: SESSION } });
  assert.equal(get.status, 405);
});

test("AGT-109 the default verifier accepts a real EdDSA service credential over HTTP", async (t) => {
  const fixture = credentialFixture();
  const harness = await startHarness(t, {
    env: {
      CLOUD_AGENT_APP_ID: "app-test-instance",
      CLOUD_AGENT_MCP_JWKS_URL: "https://auth.example.test/jwks",
    },
    now: () => 1_790_000_100_000,
    mcpFetch: async (url) => {
      assert.equal(url, "https://auth.example.test/jwks");
      return new Response(JSON.stringify(fixture.jwks), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const accepted = await harness.mcp(mcpBody("server/discover"), { token: `Bearer ${fixture.token}` });
  assert.equal(accepted.status, 200);

  const malformed = await harness.mcp(mcpBody("server/discover"), {
    token: "Bearer not.a.valid-token",
  });
  assert.equal(malformed.status, 401);
  assert.match(malformed.headers.get("www-authenticate"), /resource_metadata/);
});

test("AGT-109 falls back to the AGT-108 identity appId and official JWKS when env omits them", async (t) => {
  const fixture = credentialFixture();
  const harness = await startHarness(t, {
    env: {},
    applicationIdentity: { appId: "app-test-instance" },
    now: () => 1_790_000_100_000,
    mcpFetch: async (url) => {
      assert.equal(url, OFFICIAL_JWKS_URL);
      return new Response(JSON.stringify(fixture.jwks), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const accepted = await harness.mcp(mcpBody("server/discover"), { token: `Bearer ${fixture.token}` });
  assert.equal(accepted.status, 200);
});

test("AGT-109 application service credentials bind issuer, audience, app, service, resource and scope", () => {
  const fixture = credentialFixture();
  const accepted = verifyApplicationServiceCredential(fixture.token, CONFIG, {
    jwks: fixture.jwks,
    nowMs: 1_790_000_100_000,
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.accountId, "acct_service");

  for (const [name, override, reason] of [
    ["expired", { exp: 1_790_000_000 }, "credential_expired"],
    ["audience", { aud: "https://pi.6260381.xyz/other" }, "wrong_audience"],
    ["issuer", { iss: "mira:other" }, "wrong_issuer"],
    ["app", { app_id: "app-other" }, "wrong_app"],
    ["service", { service_id: "other" }, "wrong_service"],
    ["resource", { resource: "https://pi.6260381.xyz/other" }, "wrong_resource"],
    ["scope", { scope: ["other.read"] }, "insufficient_scope"],
    ["unknown claim", { accountId: "attacker" }, "invalid_credential"],
  ]) {
    const candidate = credentialFixture(override);
    const result = verifyApplicationServiceCredential(candidate.token, CONFIG, {
      jwks: candidate.jwks,
      nowMs: 1_790_000_100_000,
    });
    assert.equal(result.ok, false, name);
    assert.equal(result.reason, reason, name);
    assert.equal(result.status, reason === "insufficient_scope" ? 403 : 401, name);
  }
});

test("AGT-109 manifest capability toolRefs exactly equal tools/list names", async (t) => {
  const harness = await startHarness(t);
  const response = await harness.mcp(mcpBody("tools/list"));
  const names = response.body.result.tools.map((tool) => tool.name).sort();
  const declaration = buildMcpServiceDeclaration({ publicOrigin: "https://pi.6260381.xyz" });
  const refs = declaration.capabilities.flatMap((capability) => capability.toolRefs).sort();
  assert.deepEqual(refs, names);
  assert.deepEqual(refs, [...MCP_TOOL_NAMES].sort());
});

test("AGT-109 owner gateway forwards /mcp without making its own identity decision", async (t) => {
  const forwarded = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded.push({
      path: req.url,
      authorization: req.headers.authorization,
      protocol: req.headers["mcp-protocol-version"],
      body: Buffer.concat(chunks).toString("utf8"),
    });
    res.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": 'Bearer resource_metadata="https://pi.6260381.xyz/.well-known/oauth-protected-resource"',
    });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32600, message: "unauthorized" } }));
  });
  await new Promise((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => { upstream.closeAllConnections?.(); upstream.close(resolve); }));
  const port = upstream.address().port;

  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    requestAgentStream: async ({ path, method, body, headers, res }) => {
      const request = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers,
        body,
      });
      const text = await request.text();
      res.writeHead(request.status, {
        "content-type": request.headers.get("content-type"),
        "www-authenticate": request.headers.get("www-authenticate"),
      });
      res.end(text);
      return { status: request.status };
    },
  });
  const base = await gateway.start(0);
  t.after(() => gateway.stop());

  const response = await fetch(base + "/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      "mcp-method": "server/discover",
      "x-cloud-account-id": "spoofed",
    },
    body: JSON.stringify(mcpBody("server/discover")),
  });
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate"), /resource_metadata/);
  assert.equal(forwarded[0].path, "/mcp");
  assert.equal(forwarded[0].authorization, undefined);
  assert.equal(forwarded[0].protocol, MCP_PROTOCOL_VERSION);
  assert.equal(forwarded[0].body.includes("spoofed"), false);

  // Existing owner routes still require their own Cloud session.
  const status = await fetch(base + "/v1/status");
  assert.equal(status.status, 401);
});

test("AGT-109 JWT helpers use canonical compact JWS segments", () => {
  const fixture = credentialFixture();
  const [header, payload] = fixture.token.split(".");
  assert.equal(decodeJwtSegment(header).alg, "EdDSA");
  assert.equal(decodeJwtSegment(payload).aud, CONFIG.resource);
  assert.equal(decodeJwtSegment(payload).scope[0], "ask.read");
});
