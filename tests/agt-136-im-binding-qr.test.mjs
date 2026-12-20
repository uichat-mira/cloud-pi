/**
 * AGT-136: Feishu QR app registration and actionable QQ / WeChat sidecar
 * status semantics.
 *
 * The real binding store, registration state machine, conversation/ask stores
 * and loopback management API are exercised. The Feishu SDK and the Python
 * octop-gateway sidecar are deterministic doubles: no real app is created and
 * no real QQ / WeChat scan happens here.
 */
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { createFeishuRegistrationManager } from "../src/im/feishu-registration.mjs";
import { createImBindingService } from "../src/im/bindings.mjs";
import { createOctopClient, sanitizeErrorSummary } from "../src/im/octop-client.mjs";
import {
  ACCOUNT_A,
  ACCOUNT_B,
  BRIDGE_SECRET,
  PUBLIC_ORIGIN,
  startApi,
  startHarness,
} from "./helpers/octop-fixture.mjs";

const FEISHU_QR_URL = "https://open.feishu.cn/page/launcher?from=sdk&clientID=cli_test";
const FEISHU_APP_ID = "cli_abcd1234efgh";
const FEISHU_APP_SECRET = "feishu-app-secret-value";

function deferredRegisterApp({ expireIn = 300, url = FEISHU_QR_URL } = {}) {
  const calls = [];
  let resolveResult;
  let rejectResult;
  let pending;
  const registerApp = async (options) => {
    calls.push(options);
    options.onQRCodeReady({ url, expireIn });
    pending = new Promise((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    return await pending;
  };
  return {
    registerApp,
    calls,
    complete(result = { client_id: FEISHU_APP_ID, client_secret: FEISHU_APP_SECRET, user_info: { open_id: "ou_feishu_qr" } }) {
      resolveResult?.(result);
    },
    fail(error = Object.assign(new Error("denied"), { code: "user_denied" })) {
      rejectResult?.(error);
    },
  };
}

async function tick() {
  await new Promise((resolve) => setImmediate(resolve));
}

// Poll on a wall-clock deadline instead of a fixed number of event-loop turns:
// registration completion crosses async file writes that can lag on a loaded CI
// runner, which made a fixed 50-turn budget flaky.
async function waitFor(predicate, { timeoutMs = 5_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await predicate()) return true;
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  return false;
}

test("AGT-136 Feishu registration exposes a QR, is single-flight per account and returns credentials", async (t) => {
  const harness = deferredRegisterApp();
  const completed = [];
  const manager = createFeishuRegistrationManager({
    registerApp: harness.registerApp,
    ttlMs: 600_000,
    onCompleted: async (payload) => {
      completed.push(payload);
    },
  });

  const started = await manager.start({ accountId: ACCOUNT_A });
  assert.equal(started.status, "qr_ready");
  assert.equal(started.qrcodeUrl, FEISHU_QR_URL);
  assert.ok(started.remainingMs > 0);
  assert.equal(harness.calls[0].createOnly, true);
  assert.deepEqual(harness.calls[0].appPreset, { name: "烤派", desc: "烤派助手（{user}）" });
  assert.equal(harness.calls[0].appId, undefined);
  assert.ok(harness.calls[0].addons.events.items.tenant.includes("im.message.receive_v1"));

  await assert.rejects(
    () => manager.start({ accountId: ACCOUNT_A }),
    (error) => error.code === "registration_in_progress",
  );

  const status = manager.get({ accountId: ACCOUNT_A, id: started.registrationId });
  assert.equal(status.status, "qr_ready");
  assert.equal(manager.get({ accountId: ACCOUNT_B, id: started.registrationId }), null, "one account cannot read another's task");

  harness.complete();
  assert.ok(await waitFor(() => manager.get({ accountId: ACCOUNT_A, id: started.registrationId }).status === "success"));
  assert.deepEqual(completed, [
    {
      accountId: ACCOUNT_A,
      clientId: FEISHU_APP_ID,
      clientSecret: FEISHU_APP_SECRET,
      openId: "ou_feishu_qr",
    },
  ]);
  t.diagnostic("Feishu QR registration success path uses the SDK result as credentials.");
});

test("AGT-136 Feishu QR expires and reports failure without leaking the SDK error", async () => {
  let clockMs = Date.parse("2026-12-13T02:00:00.000Z");
  const clock = () => new Date(clockMs);
  const expiring = deferredRegisterApp({ expireIn: 1 });
  const manager = createFeishuRegistrationManager({
    registerApp: expiring.registerApp,
    now: clock,
    ttlMs: 600_000,
  });
  const started = await manager.start({ accountId: ACCOUNT_A });
  assert.equal(started.status, "qr_ready");

  // A wall-clock read past the SDK expiry must terminate the task even when the
  // SDK promise is still pending.
  clockMs += 5_000;
  assert.equal(manager.get({ accountId: ACCOUNT_A, id: started.registrationId }).status, "expired");

  const failing = deferredRegisterApp();
  const failedManager = createFeishuRegistrationManager({
    registerApp: failing.registerApp,
    now: clock,
    ttlMs: 600_000,
  });
  const failed = await failedManager.start({ accountId: ACCOUNT_B });
  failing.fail(Object.assign(new Error("internal host /tmp/secret token"), { code: "denied_by_platform" }));
  assert.ok(
    await waitFor(
      () => failedManager.get({ accountId: ACCOUNT_B, id: failed.registrationId }).status === "failed",
    ),
  );
  const view = failedManager.get({ accountId: ACCOUNT_B, id: failed.registrationId });
  assert.equal(view.error, "denied_by_platform");
  assert.equal(JSON.stringify(view).includes("/tmp/secret"), false);
});

test("AGT-136 a successful Feishu registration persists 0600 credentials and an account binding", async (t) => {
  const harness = deferredRegisterApp();
  const h = await startHarness(t, {
    prefix: "cloud-pi-agt136-feishu-",
    withOctop: false,
    bindings: { feishuRegisterApp: harness.registerApp, tokenTtlMs: 600_000 },
  });

  const started = await h.bindings.startFeishuQr({ accountId: ACCOUNT_A });
  assert.equal(started.status, "qr_ready");
  harness.complete();
  assert.ok(
    await waitFor(
      async () => (await h.bindings.listBindings({ accountId: ACCOUNT_A })).platforms.find((item) => item.platform === "feishu").status === "bound",
    ),
  );

  const listed = await h.bindings.listBindings({ accountId: ACCOUNT_A });
  const feishu = listed.platforms.find((item) => item.platform === "feishu");
  assert.equal(feishu.status, "bound");
  assert.equal(listed.feishu.configured, true);
  assert.ok(listed.feishu.appIdMasked.startsWith("cli_abcd"));
  assert.equal(JSON.stringify(listed).includes(FEISHU_APP_SECRET), false);

  const credentialsPath = join(h.bindings.root, "credentials", ACCOUNT_A, "feishu.json");
  const stored = JSON.parse(await readFile(credentialsPath, "utf8"));
  assert.equal(stored.appId, FEISHU_APP_ID);
  assert.equal(stored.secret, FEISHU_APP_SECRET);
  assert.equal((await stat(credentialsPath)).mode & 0o777, 0o600);

  const resolved = await h.bindings.resolveInbound({ platform: "feishu", externalUserId: "ou_feishu_qr" });
  assert.equal(resolved.accountId, ACCOUNT_A);

  // The one-time binding-code fallback remains available and unaffected.
  const token = await h.bindings.createBindToken({ accountId: ACCOUNT_B, platform: "feishu" });
  const fallback = await h.bindings.bindFromInbound({
    platform: "feishu",
    externalUserId: "ou_fallback",
    token: token.token,
  });
  assert.equal(fallback.ok, true);
  assert.equal((await h.bindings.resolveInbound({ platform: "feishu", externalUserId: "ou_fallback" })).accountId, ACCOUNT_B);
});

test("AGT-136 one Feishu identity cannot be silently moved to another account via QR", async (t) => {
  const first = deferredRegisterApp();
  const h = await startHarness(t, {
    prefix: "cloud-pi-agt136-feishu-hijack-",
    withOctop: false,
    bindings: { feishuRegisterApp: first.registerApp },
  });
  const started = await h.bindings.startFeishuQr({ accountId: ACCOUNT_A });
  first.complete();
  assert.ok(
    await waitFor(
      async () => (await h.bindings.listBindings({ accountId: ACCOUNT_A })).platforms.find((item) => item.platform === "feishu").status === "bound",
    ),
  );

  const second = deferredRegisterApp();
  const restarted = createImBindingService({
    stateDir: h.stateDir,
    env: {},
    now: h.now,
    feishuRegisterApp: second.registerApp,
  });
  const startedB = await restarted.startFeishuQr({ accountId: ACCOUNT_B });
  assert.equal(startedB.status, "qr_ready");
  second.complete();
  assert.ok(
    await waitFor(async () => {
      const view = await restarted.getFeishuQr({ accountId: ACCOUNT_B, registrationId: startedB.registrationId });
      return view.status === "failed";
    }),
  );
  const view = await restarted.getFeishuQr({ accountId: ACCOUNT_B, registrationId: startedB.registrationId });
  assert.equal(view.error, "identity_already_bound");
  assert.equal(
    (await restarted.resolveInbound({ platform: "feishu", externalUserId: "ou_feishu_qr" })).accountId,
    ACCOUNT_A,
  );
});

test("AGT-136 QQ / WeChat distinguish not-configured from unreachable and upstream rejection", async (t) => {
  const notConfigured = await startHarness(t, {
    prefix: "cloud-pi-agt136-nooctop-",
    withOctop: false,
  });
  await assert.rejects(
    () => notConfigured.bindings.startQrBind({ accountId: ACCOUNT_A, platform: "qq" }),
    (error) => error.code === "sidecar_not_configured",
  );

  const h = await startHarness(t, { prefix: "cloud-pi-agt136-octop-" });
  h.octop.fetchQrCode = async () => {
    throw Object.assign(new Error("connect refused"), { code: "sidecar_unreachable", summary: "connection_refused" });
  };
  await assert.rejects(
    () => h.bindings.startQrBind({ accountId: ACCOUNT_A, platform: "wechat" }),
    (error) => error.code === "sidecar_unreachable" && error.summary === "connection_refused",
  );

  h.octop.fetchQrCode = async () => {
    throw Object.assign(new Error("rejected"), { code: "sidecar_rejected", summary: "invalid_signature" });
  };
  await assert.rejects(
    () => h.bindings.startQrBind({ accountId: ACCOUNT_A, platform: "qq" }),
    (error) => error.code === "sidecar_rejected" && error.summary === "invalid_signature",
  );

  const upstream = await startHarness(t, { prefix: "cloud-pi-agt136-upstream-" });
  const started = await upstream.bindings.startQrBind({ accountId: ACCOUNT_B, platform: "qq" });
  upstream.octop.pollQr = async () => ({
    platform: "qq",
    status: "failed",
    error: "channel_start_failed",
    errorSummary: "bot rejected the credential",
  });
  const failed = await upstream.bindings.pollQrBind({
    accountId: ACCOUNT_B,
    platform: "qq",
    taskId: started.taskId,
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "channel_start_failed");
  assert.equal(failed.errorSummary, "bot rejected the credential");
  assert.equal(JSON.stringify(failed).includes("secret"), false);
});

test("AGT-136 octop client classifies transport/auth failures and sanitizes upstream summaries", async () => {
  const unreachable = createOctopClient({
    baseUrl: "http://127.0.0.1:8795",
    secret: BRIDGE_SECRET,
    fetchImpl: async () => {
      throw Object.assign(new Error("ECONNREFUSED"), { name: "TypeError" });
    },
  });
  await assert.rejects(
    () => unreachable.fetchQrCode("qq"),
    (error) => error.code === "sidecar_unreachable",
  );

  const rejected = createOctopClient({
    baseUrl: "http://127.0.0.1:8795",
    secret: BRIDGE_SECRET,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: "unauthenticated",
            message: "see https://internal.example/secret and token=abcdefghijklmnopqrstuvwxyz0123456789",
          },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(
    () => rejected.fetchQrCode("qq"),
    (error) =>
      error.code === "sidecar_rejected" &&
      error.summary.includes("[redacted]") &&
      !error.summary.includes("internal.example") &&
      !error.summary.includes("abcdefghijklmnopqrstuvwxyz"),
  );

  assert.equal(sanitizeErrorSummary("https://x.test/secret"), "[redacted]");
  assert.equal(sanitizeErrorSummary("platform said no to abcdefghijklmnopqrstuvwxyz012345"), "platform said no to [redacted]");
});

test("AGT-136 Web API starts/polls Feishu QR and returns actionable sidecar error codes", async (t) => {
  const harness = deferredRegisterApp();
  const h = await startHarness(t, {
    prefix: "cloud-pi-agt136-api-feishu-",
    withOctop: false,
    bindings: { feishuRegisterApp: harness.registerApp },
  });
  const { request } = await startApi(t, h);

  const anonymous = await request("POST", "/v1/im/bindings/feishu/qr", { body: {} });
  assert.equal(anonymous.status, 401);

  const withoutOrigin = await request("POST", "/v1/im/bindings/feishu/qr", { sid: "sid_a", body: {} });
  assert.equal(withoutOrigin.status, 403);

  const started = await request("POST", "/v1/im/bindings/feishu/qr", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: {},
  });
  assert.equal(started.status, 200);
  assert.equal(started.body.data.status, "qr_ready");
  assert.equal(started.body.data.qrcodeUrl, FEISHU_QR_URL);
  assert.equal(started.text.includes(FEISHU_APP_SECRET), false);
  const registrationId = started.body.data.registrationId;

  const early = await request("GET", `/v1/im/bindings/feishu/qr/${registrationId}`, { sid: "sid_a" });
  assert.equal(early.status, 200);
  assert.equal(early.body.data.status, "qr_ready");

  const otherAccount = await request("GET", `/v1/im/bindings/feishu/qr/${registrationId}`, { sid: "sid_b" });
  assert.equal(otherAccount.status, 404);

  harness.complete();
  assert.ok(
    await waitFor(async () => {
      const response = await request("GET", `/v1/im/bindings/feishu/qr/${registrationId}`, { sid: "sid_a" });
      return response.body.data.status === "success";
    }),
  );

  const listed = await request("GET", "/v1/im/bindings", { sid: "sid_a" });
  assert.equal(listed.body.data.platforms.find((item) => item.platform === "feishu").status, "bound");
  assert.equal(listed.body.data.feishu.configured, true);
  assert.equal(listed.text.includes(FEISHU_APP_SECRET), false);

  const sidecar = await startHarness(t, { prefix: "cloud-pi-agt136-api-sidecar-", withOctop: false });
  const sidecarApi = await startApi(t, sidecar);
  const notConfigured = await sidecarApi.request("POST", "/v1/im/bindings/qr", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "qq" },
  });
  assert.equal(notConfigured.status, 503);
  assert.equal(notConfigured.body.error.imCode, "sidecar_not_configured");
  assert.match(notConfigured.body.error.hint, /CLOUD_AGENT_OCTOP_URL/);
  assert.equal(notConfigured.text.includes("stack"), false);

  const unreachable = await startHarness(t, { prefix: "cloud-pi-agt136-api-unreachable-" });
  unreachable.octop.fetchQrCode = async () => {
    throw Object.assign(new Error("refused"), { code: "sidecar_unreachable", summary: "connection_refused" });
  };
  const unreachableApi = await startApi(t, unreachable);
  const unreachableResponse = await unreachableApi.request("POST", "/v1/im/bindings/qr", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: { platform: "qq" },
  });
  assert.equal(unreachableResponse.status, 503);
  assert.equal(unreachableResponse.body.error.imCode, "sidecar_unreachable");
  assert.equal(unreachableResponse.body.error.imCode === notConfigured.body.error.imCode, false);
  assert.match(unreachableResponse.body.error.hint, /CLOUD_AGENT_OCTOP_URL/);
  assert.equal(unreachableResponse.text.includes(BRIDGE_SECRET), false);
});
