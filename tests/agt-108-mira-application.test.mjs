/**
 * AGT-108: public Mira application manifest, registration verification and
 * instance identity lifecycle.
 *
 * The real identity file, manifest builder, HTTP server and owner gateway are
 * exercised. External dependencies are only the injected gateway upstream and
 * the scheduler stub used by the management API.
 */
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManagementApi } from "../src/api/index.mjs";
import { createOwnerGateway, loadOwnerGatewayConfig } from "../src/api/owner-gateway.mjs";
import { createCloudAgentApp, loadAppConfig } from "../src/app.mjs";
import { MCP_TOOL_NAMES } from "../src/mcp/declaration.mjs";
import {
  APPLICATION_IDENTITY_FILE,
  APPLICATION_LIMITS,
  MIRA_APPLICATION_MANIFEST_PATH,
  MIRA_REGISTRATION_VERIFY_PATH,
  buildApplicationManifest,
  createMiraApplicationService,
  loadOrCreateApplicationIdentity,
} from "../src/mira/application.mjs";
import { fakeAppDeps } from "./helpers/app-fixture.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const ORIGIN = "https://pi.6260381.xyz";

async function tempDir(t, prefix = "agt-108-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  useTempDir(t, dir);
  return dir;
}

function jsonResponse(data, status = 200) {
  return { status, data: Buffer.from(typeof data === "string" ? data : JSON.stringify(data)) };
}

function assertSameOrigin(manifest) {
  const urls = [
    manifest.homeUrl,
    manifest.oauth.clientId,
    ...manifest.oauth.redirectUris,
    manifest.registrationVerification.endpoint,
    ...manifest.services.flatMap((service) => [
      service.protocol.endpoint,
      service.resource,
    ]),
  ].filter((value) => value.startsWith("https://"));
  for (const value of urls) assert.equal(new URL(value).origin, ORIGIN, value);
  for (const uri of manifest.oauth.redirectUris) assert.equal(new URL(uri).search, "");
}

function assertStrictShape(manifest, expectedAppId) {
  assert.deepEqual(Object.keys(manifest).sort(), [
    "appId",
    "description",
    "homeUrl",
    "iconUrl",
    "manifestRevision",
    "name",
    "oauth",
    "projectId",
    "registrationVerification",
    "schemaVersion",
    "services",
  ]);
  assert.deepEqual(Object.keys(manifest.oauth).sort(), ["clientId", "redirectUris"]);
  assert.deepEqual(Object.keys(manifest.registrationVerification), ["endpoint"]);
  assert.equal(manifest.schemaVersion, "1");
  assert.equal(manifest.appId, expectedAppId);
  assert.equal(manifest.projectId, "cloud-pi");
  assert.equal(manifest.name, "烤派");
  assert.equal(manifest.description, "由 Mira 支持的云端智能体");
  assert.equal(manifest.homeUrl, `${ORIGIN}/`);
  assert.equal(manifest.iconUrl, `${ORIGIN}/brand/icon.png`);
  assert.equal(manifest.manifestRevision, 3);
  assert.equal(manifest.oauth.clientId, "cloud-pi-6260381");
  assert.deepEqual(manifest.oauth.redirectUris, [`${ORIGIN}/oauth/callback`]);
  assert.equal(manifest.registrationVerification.endpoint, `${ORIGIN}${MIRA_REGISTRATION_VERIFY_PATH}`);
  assert.equal(manifest.services.length, 2);

  const service = manifest.services.find((entry) => entry.serviceId === "ask");
  assert.ok(service, "the MCP ask service must remain declared");
  assert.equal(service.name, "问答服务");
  assert.match(service.description, /^烤派/);
  assert.equal(service.type, "mcp");
  assert.equal(service.protocol.name, "mcp");
  assert.equal(service.protocol.version, "2026-07-28");
  assert.equal(service.protocol.endpoint, `${ORIGIN}/mcp`);
  assert.equal(service.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(service.scopes, ["ask.read"]);
  assert.deepEqual(service.targets, ["mobile", "desktop"]);
  const allowedServiceKeys = new Set([
    "serviceId",
    "name",
    "description",
    "type",
    "protocol",
    "resource",
    "scopes",
    "targets",
    "capabilities",
    "toolGovernance",
    "extensions",
  ]);
  for (const key of Object.keys(service)) assert.ok(allowedServiceKeys.has(key), `unexpected service key ${key}`);
  assert.deepEqual(Object.keys(service.protocol).sort(), ["endpoint", "name", "version"]);
  const toolRefs = (service.capabilities ?? []).flatMap((capability) => capability.toolRefs).sort();
  assert.deepEqual(toolRefs, [...MCP_TOOL_NAMES].sort());

  const conversation = manifest.services.find((entry) => entry.serviceId === "conversation");
  assert.ok(conversation, "the conversation service must be declared");
  assert.equal(conversation.name, "对话服务");
  assert.match(conversation.description, /^烤派/);
  assert.equal(conversation.type, "http");
  assert.equal(conversation.protocol.name, "http");
  assert.equal(conversation.protocol.endpoint, `${ORIGIN}/v1/conversations`);
  assert.equal(conversation.resource, `${ORIGIN}/v1`);
  assert.deepEqual(conversation.scopes, ["conversation"]);
  assert.deepEqual(conversation.targets, ["mobile"]);
  for (const key of Object.keys(conversation)) {
    assert.ok(allowedServiceKeys.has(key), `unexpected conversation service key ${key}`);
  }
  assert.equal(conversation.extensions.sse, "/v1/ask/:runId/events");
  assertSameOrigin(manifest);
}

test("AGT-108 identity is generated once, persisted 0600 and reused on restart", async (t) => {
  const dir = await tempDir(t);
  const warnings = [];
  const first = await loadOrCreateApplicationIdentity({
    stateDir: dir,
    logger: { warn: (message) => warnings.push(message) },
  });
  assert.equal(first.created, true);
  assert.match(first.appId, /^cloud-pi-[0-9a-f]{18}$/);
  assert.ok(first.appSecret.length >= 32);

  const file = join(dir, APPLICATION_IDENTITY_FILE);
  const [mode, dirMode] = await Promise.all([
    stat(file).then((info) => info.mode & 0o777),
    stat(dir).then((info) => info.mode & 0o777),
  ]);
  assert.equal(mode, 0o600);
  assert.equal(dirMode, 0o700);

  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(stored).sort(), ["appId", "appSecret"]);
  assert.equal(stored.appId, first.appId);
  assert.equal(stored.appSecret, first.appSecret);

  const second = await loadOrCreateApplicationIdentity({ stateDir: dir, logger: { warn: (message) => warnings.push(message) } });
  assert.equal(second.created, false);
  assert.equal(second.appId, first.appId);
  assert.equal(second.appSecret, first.appSecret);
  assert.equal(warnings.length, 0);
});

test("AGT-108 concurrent first starts share one registration that survives a restart", async (t) => {
  const stateDir = await tempDir(t);
  const starts = await Promise.all(Array.from({ length: 8 }, () => loadOrCreateApplicationIdentity({ stateDir })));
  assert.equal(starts.filter((identity) => identity.created).length, 1);
  const restarted = await loadOrCreateApplicationIdentity({ stateDir });
  assert.equal(restarted.created, false);
  const service = createMiraApplicationService({ identity: restarted });
  for (const { appId, appSecret } of starts) {
    assert.equal(service.manifest.appId, appId);
    assert.ok(service.verifyCredentials(appId, appSecret));
  }
  assert.deepEqual(await readdir(stateDir), [APPLICATION_IDENTITY_FILE]);
});

test("AGT-108 a damaged identity blocks startup without rotating the registration", async (t) => {
  const stateDir = await tempDir(t);
  const file = join(stateDir, APPLICATION_IDENTITY_FILE);
  for (const contents of ["{", "{}"]) {
    await writeFile(file, contents, { mode: 0o600 });
    await assert.rejects(loadOrCreateApplicationIdentity({ stateDir }), { code: "app_identity_invalid" });
    assert.equal(await readFile(file, "utf8"), contents);
  }
});

test("AGT-108 an over-broad identity file is tightened without changing identity", async (t) => {
  const dir = await tempDir(t);
  const original = await loadOrCreateApplicationIdentity({ stateDir: dir });
  const file = join(dir, APPLICATION_IDENTITY_FILE);
  await chmod(file, 0o644);
  const warnings = [];
  const loaded = await loadOrCreateApplicationIdentity({
    stateDir: dir,
    logger: { warn: (message) => warnings.push(message) },
  });
  assert.equal(loaded.appId, original.appId);
  assert.equal(loaded.appSecret, original.appSecret);
  assert.equal(loaded.permissionTightened, true);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].includes(original.appSecret), false);
});

test("AGT-108 manifest is strict, same-origin, secret-free and matches the stored appId", async (t) => {
  const dir = await tempDir(t);
  const identity = await loadOrCreateApplicationIdentity({ stateDir: dir });
  const manifest = buildApplicationManifest({ appId: identity.appId });
  assertStrictShape(manifest, identity.appId);
  assert.equal(JSON.stringify(manifest).includes(identity.appSecret), false);
});

test("AGT-108 verification uses constant-time comparison and rate limits failures", async (t) => {
  const dir = await tempDir(t);
  const identity = await loadOrCreateApplicationIdentity({ stateDir: dir });
  const warnings = [];
  const service = createMiraApplicationService({ identity, logger: { warn: (message) => warnings.push(message) } });
  const wrongSecret = `${identity.appSecret.slice(0, -1)}${identity.appSecret.endsWith("a") ? "b" : "a"}`;
  const wrongId = `${identity.appId.slice(0, -1)}${identity.appId.endsWith("a") ? "b" : "a"}`;

  const success = await service.handleHttp({
    method: "POST",
    pathname: MIRA_REGISTRATION_VERIFY_PATH,
    body: { appId: identity.appId, appSecret: identity.appSecret },
    clientIp: "198.51.100.1",
  });
  assert.equal(success.status, 200);
  assert.deepEqual(success.body, { ok: true, appId: identity.appId });

  const wrongSecretResponse = await service.handleHttp({
    method: "POST",
    pathname: MIRA_REGISTRATION_VERIFY_PATH,
    body: { appId: identity.appId, appSecret: wrongSecret },
    clientIp: "198.51.100.1",
  });
  const wrongIdResponse = await service.handleHttp({
    method: "POST",
    pathname: MIRA_REGISTRATION_VERIFY_PATH,
    body: { appId: wrongId, appSecret: identity.appSecret },
    clientIp: "198.51.100.1",
  });
  assert.equal(wrongSecretResponse.status, 401);
  assert.equal(wrongIdResponse.status, 401);
  assert.deepEqual(wrongSecretResponse.body, wrongIdResponse.body);

  for (const body of [undefined, {}, { appId: identity.appId }, { appId: identity.appId, appSecret: identity.appSecret, extra: 1 }]) {
    const response = await service.handleHttp({
      method: "POST",
      pathname: MIRA_REGISTRATION_VERIFY_PATH,
      body,
      clientIp: "198.51.100.2",
    });
    assert.equal(response.status, 400);
  }

  let last;
  for (let attempt = 0; attempt < APPLICATION_LIMITS.failuresPerWindow; attempt += 1) {
    last = await service.handleHttp({
      method: "POST",
      pathname: MIRA_REGISTRATION_VERIFY_PATH,
      body: { appId: identity.appId, appSecret: wrongSecret },
      clientIp: "203.0.113.9",
    });
    assert.equal(last.status, 401);
  }
  last = await service.handleHttp({
    method: "POST",
    pathname: MIRA_REGISTRATION_VERIFY_PATH,
    body: { appId: identity.appId, appSecret: wrongSecret },
    clientIp: "203.0.113.9",
  });
  assert.equal(last.status, 429);

  for (const response of [success, wrongSecretResponse, wrongIdResponse, last]) {
    assert.equal(JSON.stringify(response).includes(identity.appSecret), false);
  }
  assert.equal(warnings.some((line) => line.includes(identity.appSecret)), false);
});

test("AGT-108 management API serves the manifest and verification without the owner gateway", async (t) => {
  const dir = await tempDir(t);
  const scheduler = { async listSchedules() { return []; } };
  const api = createManagementApi({
    scheduler,
    host: "127.0.0.1",
    port: 0,
    env: { CLOUD_AGENT_STATE_DIR: dir },
    logger: { info() {}, warn() {} },
    shutdownTimeoutMs: 200,
  });
  const address = await api.start();
  addCleanupStop(t, () => api.stop());
  const base = address.url.replace(/\/v1$/, "");

  const manifestResponse = await fetch(base + MIRA_APPLICATION_MANIFEST_PATH);
  assert.equal(manifestResponse.status, 200);
  const manifest = await manifestResponse.json();
  const stored = JSON.parse(await readFile(join(dir, APPLICATION_IDENTITY_FILE), "utf8"));
  assertStrictShape(manifest, stored.appId);
  assert.equal(JSON.stringify(manifest).includes(stored.appSecret), false);

  const success = await fetch(base + MIRA_REGISTRATION_VERIFY_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cloud-client-ip": "192.0.2.10" },
    body: JSON.stringify({ appId: stored.appId, appSecret: stored.appSecret }),
  });
  assert.equal(success.status, 200);
  assert.deepEqual(await success.json(), { ok: true, appId: stored.appId });

  const rejected = await fetch(base + MIRA_REGISTRATION_VERIFY_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cloud-client-ip": "192.0.2.10" },
    body: JSON.stringify({ appId: stored.appId, appSecret: "not-the-right-secret" }),
  });
  assert.equal(rejected.status, 401);
  const rejectedText = await rejected.text();
  assert.equal(rejectedText.includes(stored.appSecret), false);

  const missing = await fetch(base + MIRA_REGISTRATION_VERIFY_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cloud-client-ip": "192.0.2.10" },
    body: JSON.stringify({ appId: stored.appId }),
  });
  assert.equal(missing.status, 400);

  const tooLarge = await fetch(base + MIRA_REGISTRATION_VERIFY_PATH, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cloud-client-ip": "192.0.2.10" },
    body: "x".repeat(APPLICATION_LIMITS.maxBodyBytes + 1),
  });
  assert.equal(tooLarge.status, 413);
});

test("AGT-108 public gateway paths need no bearer, are forwarded and keep auth on /v1", async (t) => {
  const dir = await tempDir(t);
  const identity = await loadOrCreateApplicationIdentity({ stateDir: dir });
  const forwarded = [];
  let authCalls = 0;
  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    authorize: async () => { authCalls += 1; return { status: 401 }; },
    requestAgent: async ({ path, method, body, headers }) => {
      forwarded.push({ path, method, body: body?.toString("utf8"), headers });
      if (path === MIRA_APPLICATION_MANIFEST_PATH) {
        return jsonResponse(buildApplicationManifest({ appId: identity.appId }));
      }
      return jsonResponse({ ok: true, appId: identity.appId });
    },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const manifest = await fetch(base + MIRA_APPLICATION_MANIFEST_PATH);
  assert.equal(manifest.status, 200);
  assert.equal((await manifest.json()).appId, identity.appId);
  assert.equal(forwarded[0].path, MIRA_APPLICATION_MANIFEST_PATH);
  assert.equal(forwarded[0].method, "GET");
  assert.equal(forwarded[0].headers.authorization, undefined);
  assert.ok(forwarded[0].headers["x-cloud-client-ip"]);

  const verifyBody = JSON.stringify({ appId: identity.appId, appSecret: identity.appSecret });
  const verify = await fetch(base + MIRA_REGISTRATION_VERIFY_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: verifyBody,
  });
  assert.equal(verify.status, 200);
  assert.equal(forwarded[1].path, MIRA_REGISTRATION_VERIFY_PATH);
  assert.equal(forwarded[1].method, "POST");
  assert.equal(forwarded[1].body, verifyBody);
  assert.equal(forwarded[1].headers.authorization, undefined);
  assert.equal(authCalls, 0);

  assert.equal((await fetch(base + "/v1/ask", { method: "POST" })).status, 401);
  assert.equal((await fetch(base + "/v1/schedules")).status, 401);
  assert.equal((await fetch(base + "/v1/nope")).status, 404);
  assert.equal((await fetch(base + MIRA_REGISTRATION_VERIFY_PATH)).status, 404);
  assert.equal((await fetch(base + MIRA_APPLICATION_MANIFEST_PATH, { method: "POST" })).status, 404);
});

test("AGT-108 public gateway surface has its own body cap and per-IP/global rate limit", async (t) => {
  let calls = 0;
  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    authorize: async () => 200,
    requestAgent: async () => { calls += 1; return jsonResponse({ ok: true }); },
    publicRateLimit: { perIp: 3, global: 4, windowMs: 60_000 },
    now: () => 1_000,
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const tooLarge = await fetch(base + MIRA_REGISTRATION_VERIFY_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(APPLICATION_LIMITS.maxBodyBytes + 1),
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(calls, 0);

  // The oversized attempt is rejected before any upstream forwarding but still
  // counts against the public budget, so one more request remains.
  assert.equal((await fetch(base + MIRA_APPLICATION_MANIFEST_PATH)).status, 200);
  assert.equal((await fetch(base + MIRA_APPLICATION_MANIFEST_PATH)).status, 200);
  const limited = await fetch(base + MIRA_APPLICATION_MANIFEST_PATH);
  assert.equal(limited.status, 429);
  assert.equal(calls, 2);
});

test("AGT-108 the public gateway global window also limits distinct clients", async (t) => {
  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    authorize: async () => 200,
    requestAgent: async () => jsonResponse({ ok: true }),
    publicRateLimit: { perIp: 10, global: 2, windowMs: 60_000 },
    now: () => 2_000,
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  assert.equal((await fetch(base + MIRA_APPLICATION_MANIFEST_PATH, {
    headers: { "x-forwarded-for": "192.0.2.1" },
  })).status, 200);
  assert.equal((await fetch(base + MIRA_APPLICATION_MANIFEST_PATH, {
    headers: { "x-forwarded-for": "192.0.2.2" },
  })).status, 200);
  assert.equal((await fetch(base + MIRA_APPLICATION_MANIFEST_PATH, {
    headers: { "x-forwarded-for": "192.0.2.3" },
  })).status, 429);
});

test("AGT-108 app startup creates the identity once and passes it to the API", async (t) => {
  const dir = await tempDir(t);
  const deps = fakeAppDeps();
  const captured = [];
  const createManagementApiOriginal = deps.createManagementApi;
  deps.createManagementApi = (options) => {
    captured.push(options);
    return createManagementApiOriginal(options);
  };
  const entries = [];
  const config = loadAppConfig(
    {
      CLOUD_AGENT_CHANNELS: "none",
      CLOUD_AGENT_STATE_DIR: join(dir, "state"),
      RESEARCH_RUNS_DIR: join(dir, "runs"),
    },
    { baseDir: dir },
  );
  const app = createCloudAgentApp({
    env: { CLOUD_AGENT_CHANNELS: "none" },
    baseDir: dir,
    config,
    deps,
    log: (entry) => entries.push(entry),
  });
  await app.start();
  addCleanupStop(t, () => app.stop());

  const file = join(dir, "state", APPLICATION_IDENTITY_FILE);
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].applicationIdentity.appId, stored.appId);
  assert.equal(captured[0].applicationIdentity.appSecret, stored.appSecret);
  assert.equal(entries.some((entry) => JSON.stringify(entry).includes(stored.appSecret)), false);
  const identityLog = entries.find((entry) => entry.event === "cloud_agent_application_identity");
  assert.equal(identityLog?.appId, stored.appId);
});
