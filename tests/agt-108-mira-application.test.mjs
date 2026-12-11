/**
 * AGT-108: Mira ID public application surface.
 *
 * Covers the persisted application identity, the strict discovery manifest,
 * registration verification, the gateway's explicit public routes and the
 * unchanged authenticated `/v1/*` boundary.
 */
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  APP_IDENTITY_FILE,
  loadOrCreateAppIdentity,
  verifyAppCredentials,
} from "../src/api/app-identity.mjs";
import { buildApplicationManifest } from "../src/api/application.mjs";
import { createOwnerGateway, loadOwnerGatewayConfig } from "../src/api/owner-gateway.mjs";
import { startApiHarness, tempRoot } from "./agt-034-helpers.mjs";

const ORIGIN = "https://pi.6260381.xyz";
const bearer = "Bearer mcs_v1.abcdefgh12345678";

function assertStrictManifest(manifest, appId) {
  assert.deepEqual(Object.keys(manifest).sort(), [
    "appId",
    "description",
    "homeUrl",
    "manifestRevision",
    "name",
    "oauth",
    "projectId",
    "registrationVerification",
    "schemaVersion",
    "services",
  ]);
  assert.equal(manifest.schemaVersion, "1");
  assert.equal(manifest.appId, appId);
  assert.equal(manifest.projectId, "cloud-pi");
  assert.equal(manifest.name, "Mira Cloud Pi");
  assert.equal(manifest.description, "自托管的 Mira 云 Agent 运行时");
  assert.equal(manifest.homeUrl, `${ORIGIN}/`);
  assert.equal(manifest.manifestRevision, 1);

  assert.deepEqual(Object.keys(manifest.oauth).sort(), ["clientId", "redirectUris"]);
  assert.equal(manifest.oauth.clientId, "cloud-pi-6260381");
  assert.deepEqual(manifest.oauth.redirectUris, [`${ORIGIN}/oauth/callback`]);

  assert.deepEqual(Object.keys(manifest.registrationVerification), ["endpoint"]);
  assert.equal(manifest.registrationVerification.endpoint, `${ORIGIN}/mira/verify-registration`);

  assert.equal(manifest.services.length, 1);
  const [service] = manifest.services;
  assert.deepEqual(Object.keys(service).sort(), [
    "name",
    "protocol",
    "resource",
    "scopes",
    "serviceId",
    "targets",
    "type",
  ]);
  assert.equal(service.serviceId, "ask");
  assert.equal(service.name, "问答服务");
  assert.equal(service.type, "mcp");
  assert.deepEqual(service.protocol, {
    name: "mcp",
    version: "2026-07-28",
    endpoint: `${ORIGIN}/mcp`,
  });
  assert.equal(service.resource, `${ORIGIN}/mcp`);
  assert.deepEqual(service.scopes, ["ask.read"]);
  assert.deepEqual(service.targets, ["mobile", "desktop"]);

  const urls = [
    manifest.homeUrl,
    manifest.registrationVerification.endpoint,
    ...manifest.oauth.redirectUris,
    service.protocol.endpoint,
    service.resource,
  ];
  for (const value of urls) {
    const url = new URL(value);
    assert.equal(url.origin, ORIGIN, `${value} must share the registered origin`);
  }
  for (const redirect of manifest.oauth.redirectUris) {
    const url = new URL(redirect);
    assert.equal(url.search, "", "redirectUris must not contain a query");
    assert.equal(url.hash, "", "redirectUris must not contain a fragment");
    assert.equal(redirect.includes("*"), false, "redirectUris must not contain wildcards");
  }
}

function apiForwarder(address) {
  const origin = new URL(address.url).origin;
  return async ({ path, method, body }) => {
    const headers = {};
    if (body?.length) headers["content-type"] = "application/json";
    const response = await fetch(origin + path, {
      method,
      headers,
      body: body?.length ? body : undefined,
    });
    return { status: response.status, data: Buffer.from(await response.arrayBuffer()) };
  };
}

async function startHarness(t) {
  const identity = await loadOrCreateAppIdentity({ stateDir: await tempRoot(t, "cloud-pi-identity-") });
  const harness = await startApiHarness(t, { apiOptions: { appIdentity: identity } });
  return { identity, harness };
}

test("identity is generated once, persisted 0600 in a 0700 directory and reused", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-app-identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const warnings = [];
  const first = await loadOrCreateAppIdentity({ stateDir: dir, logger: { warn: (line) => warnings.push(line) } });
  const file = join(dir, APP_IDENTITY_FILE);

  assert.match(first.appId, /^app_[a-f0-9]{32}$/);
  assert.ok(first.appSecret.length >= 32);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal(warnings.length, 0);

  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stored.appId, first.appId);
  assert.equal(stored.appSecret, first.appSecret);

  // A restart reuses the same identity, which is what keeps the Mira ID
  // registration valid across upgrades.
  const second = await loadOrCreateAppIdentity({ stateDir: dir });
  assert.deepEqual(second, first);
  assert.equal(buildApplicationManifest({ appId: second.appId }).appId, first.appId);

  // A too-wide mode is repaired with a warning rather than taking the Agent
  // offline; the file contents must not change.
  await chmod(file, 0o644);
  await chmod(dir, 0o755);
  const tightened = await loadOrCreateAppIdentity({
    stateDir: dir,
    logger: { warn: (line) => warnings.push(line) },
  });
  assert.deepEqual(tightened, first);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal(warnings.length, 2);
  assert.equal(warnings.join("\n").includes(first.appSecret), false);
});

test("credential comparison accepts only the exact pair", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-app-identity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const identity = await loadOrCreateAppIdentity({ stateDir: dir });
  assert.equal(verifyAppCredentials(identity, { appId: identity.appId, appSecret: identity.appSecret }), true);
  assert.equal(verifyAppCredentials(identity, { appId: identity.appId, appSecret: "wrong" }), false);
  assert.equal(verifyAppCredentials(identity, { appId: "app_other", appSecret: identity.appSecret }), false);
  assert.equal(verifyAppCredentials(identity, {}), false);
});

test("manifest is public, strict, same-origin and never contains the app secret", async (t) => {
  const { identity, harness } = await startHarness(t);
  const response = await harness.request("GET", "/.well-known/mira-application");
  assert.equal(response.status, 200);
  assertStrictManifest(response.body, identity.appId);
  assert.equal(response.text.includes(identity.appSecret), false);
  assert.equal(response.text.includes('"ok"'), false, "the manifest must be the raw schema document");

  const built = buildApplicationManifest({ appId: identity.appId });
  assertStrictManifest(JSON.parse(JSON.stringify(built)), identity.appId);
});

test("verification returns 200 only for the saved pair and never distinguishes failures", async (t) => {
  const { identity, harness } = await startHarness(t);

  const ok = await harness.request("POST", "/mira/verify-registration", {
    appId: identity.appId,
    appSecret: identity.appSecret,
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { ok: true, appId: identity.appId });

  const wrongSecret = await harness.request("POST", "/mira/verify-registration", {
    appId: identity.appId,
    appSecret: "not-the-secret",
  });
  assert.equal(wrongSecret.status, 401);
  assert.equal(wrongSecret.body.error.code, "unauthorized");
  assert.equal(wrongSecret.text.includes(identity.appSecret), false);

  const wrongAppId = await harness.request("POST", "/mira/verify-registration", {
    appId: "app_00000000000000000000000000000000",
    appSecret: identity.appSecret,
  });
  assert.equal(wrongAppId.status, 401);
  assert.deepEqual(wrongAppId.body.error, wrongSecret.body.error);

  const missing = await harness.request("POST", "/mira/verify-registration", { appId: identity.appId });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, "invalid_request");

  const oversized = await harness.request(
    "POST",
    "/mira/verify-registration",
    JSON.stringify({ appId: identity.appId, appSecret: "x".repeat(2048) }),
  );
  assert.equal(oversized.status, 413);
  assert.equal(harness.logger.lines.join("\n").includes(identity.appSecret), false);
});

test("gateway public routes bypass bearer while /v1 stays authenticated", async (t) => {
  const { identity, harness } = await startHarness(t);
  const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
  let authCalls = 0;
  const forwarded = [];
  const forward = apiForwarder(harness.address);
  const gw = createOwnerGateway({
    config,
    authorize: async () => {
      authCalls += 1;
      return 200;
    },
    requestAgent: async (request) => {
      forwarded.push({ path: request.path, method: request.method });
      return await forward(request);
    },
    publicRateLimits: { perIpPerWindow: 100, globalPerWindow: 100, windowMs: 60_000 },
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());

  const manifest = await fetch(base + "/.well-known/mira-application");
  assert.equal(manifest.status, 200);
  assertStrictManifest(await manifest.json(), identity.appId);
  assert.equal(authCalls, 0);

  const verified = await fetch(base + "/mira/verify-registration", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appId: identity.appId, appSecret: identity.appSecret }),
  });
  assert.equal(verified.status, 200);
  assert.deepEqual(await verified.json(), { ok: true, appId: identity.appId });
  assert.equal(authCalls, 0);

  const wrong = await fetch(base + "/mira/verify-registration", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appId: identity.appId, appSecret: "no" }),
  });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.text()).includes(identity.appSecret), false);

  // Caller input cannot select an authenticated management route on the public
  // branch: only the two fixed paths may be forwarded.
  assert.deepEqual(forwarded, [
    { path: "/.well-known/mira-application", method: "GET" },
    { path: "/mira/verify-registration", method: "POST" },
    { path: "/mira/verify-registration", method: "POST" },
  ]);
  assert.equal(forwarded.some((entry) => entry.path.startsWith("/v1/")), false);

  // The manifest advertises /mcp, but this card does not implement it.
  const mcp = await fetch(base + "/mcp", { method: "POST" });
  assert.equal(mcp.status, 501);
  assert.deepEqual(await mcp.json(), { error: "not_implemented" });

  // Existing authentication boundary is unchanged.
  assert.equal((await fetch(base + "/v1/ask", { method: "POST" })).status, 401);
  assert.equal((await fetch(base + "/v1/schedules")).status, 401);
  assert.equal((await fetch(base + "/v1/nope")).status, 404);
  assert.equal((await fetch(base + "/v1/status", { headers: { authorization: bearer } })).status, 200);
  assert.equal(authCalls, 1);
});

test("public surface enforces per-IP and global limits plus the 1KB body cap", async (t) => {
  const { identity, harness } = await startHarness(t);
  const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
  let calls = 0;
  const gw = createOwnerGateway({
    config,
    authorize: async () => 200,
    requestAgent: async ({ path, method, body }) => {
      calls += 1;
      return await apiForwarder(harness.address)({ path, method, body });
    },
    publicRateLimits: { perIpPerWindow: 2, globalPerWindow: 100, windowMs: 60_000 },
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());

  assert.equal((await fetch(base + "/.well-known/mira-application")).status, 200);
  assert.equal((await fetch(base + "/.well-known/mira-application")).status, 200);
  assert.equal((await fetch(base + "/.well-known/mira-application")).status, 429);
  assert.equal(calls, 2);

  const globalGw = createOwnerGateway({
    config,
    authorize: async () => 200,
    requestAgent: async ({ path, method, body }) => await apiForwarder(harness.address)({ path, method, body }),
    publicRateLimits: { perIpPerWindow: 100, globalPerWindow: 2, windowMs: 60_000 },
  });
  const globalBase = await globalGw.start(0);
  t.after(() => globalGw.stop());
  assert.equal((await fetch(globalBase + "/.well-known/mira-application")).status, 200);
  assert.equal((await fetch(globalBase + "/.well-known/mira-application")).status, 200);
  assert.equal((await fetch(globalBase + "/.well-known/mira-application")).status, 429);

  const capGw = createOwnerGateway({
    config,
    authorize: async () => 200,
    requestAgent: async ({ path, method, body }) => await apiForwarder(harness.address)({ path, method, body }),
    publicRateLimits: { perIpPerWindow: 100, globalPerWindow: 100, windowMs: 60_000 },
  });
  const capBase = await capGw.start(0);
  t.after(() => capGw.stop());
  const oversized = await fetch(capBase + "/mira/verify-registration", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appId: identity.appId, appSecret: "x".repeat(2048) }),
  });
  assert.equal(oversized.status, 413);
});
