/**
 * AGT-118: Web login loop — same-origin browser session, CSRF/Origin writes and
 * two-account isolation.
 *
 * The real loopback HTTP server, OAuth state files, conversation/memory stores
 * and Ask service are exercised. Only the Mira ID token/application-session HTTP
 * endpoints are injected and the model runtime is a deterministic double.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManagementApi } from "../src/api/server.mjs";
import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import {
  WEB_CONTENT_SECURITY_POLICY,
  createOwnerGateway,
  loadOwnerGatewayConfig,
} from "../src/api/owner-gateway.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import {
  MIRA_OAUTH_APPLICATION_SESSION_PATH,
  MIRA_OAUTH_ISSUER,
  MIRA_OAUTH_LOGOUT_PATH,
  MIRA_OAUTH_TOKEN_PATH,
  OAUTH_CSRF_COOKIE,
  OAUTH_SESSION_COOKIE,
  createMiraOAuthService,
} from "../src/mira/oauth.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const PUBLIC_ORIGIN = "https://pi.6260381.xyz";
const AUTH_ORIGIN = "https://cloud-auth.tomzlab.cn";
const CLIENT_ID = "cloud-pi-6260381";
const APP_ID = "cloud-pi-abcdef0123456789";
const ACCOUNT_A = "acct_web_alice";
const ACCOUNT_B = "acct_web_bob";

const LOGINS = Object.freeze({
  alice: { subject: ACCOUNT_A, token: "mas_v1.alice-web-session", ttl: 3600 },
  bob: { subject: ACCOUNT_B, token: "mas_v1.bob-web-session", ttl: 3600 },
  short: { subject: "acct_web_short", token: "mas_v1.short-web-session", ttl: 30 },
});

function createClock(iso) {
  let value = Date.parse(iso);
  return {
    now: () => value,
    advance(ms) {
      value += ms;
    },
  };
}

function jsonResponse(data, status = 200) {
  return {
    status,
    async json() {
      return typeof data === "function" ? data() : data;
    },
  };
}

function createAuthFetch(clock, { revoked } = {}) {
  const tokenToLogin = new Map();
  async function fetchImpl(url, init = {}) {
    if (url === `${AUTH_ORIGIN}${MIRA_OAUTH_TOKEN_PATH}`) {
      const body = new URLSearchParams(init.body);
      const login = LOGINS[body.get("code")];
      if (!login) return jsonResponse({ error: "invalid_grant" }, 400);
      tokenToLogin.set(login.token, login);
      return jsonResponse({
        access_token: login.token,
        token_type: "Bearer",
        expires_in: login.ttl,
        expiresAt: new Date(clock.now() + login.ttl * 1000).toISOString(),
        issuer: MIRA_OAUTH_ISSUER,
        subject: login.subject,
        audience: CLIENT_ID,
        appId: APP_ID,
      });
    }
    if (url === `${AUTH_ORIGIN}${MIRA_OAUTH_APPLICATION_SESSION_PATH}`) {
      const token = String(init.headers?.authorization ?? "").replace(/^Bearer /, "");
      const login = tokenToLogin.get(token);
      if (!login) return jsonResponse({ error: "invalid_token" }, 401);
      return jsonResponse({
        issuer: MIRA_OAUTH_ISSUER,
        subject: login.subject,
        audience: CLIENT_ID,
        appId: APP_ID,
        expiresAt: new Date(clock.now() + login.ttl * 1000).toISOString(),
      });
    }
    if (url === `${AUTH_ORIGIN}${MIRA_OAUTH_LOGOUT_PATH}`) {
      revoked?.push(String(init.headers?.authorization ?? "").replace(/^Bearer /, ""));
      return { status: 204 };
    }
    return jsonResponse({ error: "not_found" }, 404);
  }
  return fetchImpl;
}

function createEchoRuntime() {
  return {
    model: { providerId: "fake", modelId: "fake-model" },
    async run(prompt, { onEvent } = {}) {
      const text = "ok";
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

function cookieHeader(session) {
  return `${OAUTH_SESSION_COOKIE}=${session.sessionId}; ${OAUTH_CSRF_COOKIE}=${session.csrfToken}`;
}

function setCookies(response) {
  return typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
}

function readCookieValue(cookies, name) {
  const prefix = `${name}=`;
  for (const value of cookies) {
    if (!value.startsWith(prefix)) continue;
    const rest = value.slice(prefix.length);
    return rest.slice(0, rest.indexOf(";"));
  }
  return null;
}

async function startHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt118-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const clock = createClock("2026-12-12T05:00:00.000Z");
  const now = () => new Date(clock.now());
  const revoked = [];

  const askStore = createAskStore({ stateDir, env: {}, now });
  const conversationStore = createConversationStore({ stateDir, env: {}, now });
  const memoryStore = createMemoryStore({ stateDir, env: {}, now });
  const askService = createAskService({
    store: askStore,
    runtime: createEchoRuntime(),
    now,
    quota: false,
    logger: { warn() {} },
  });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask: askService,
    now,
    logger: { warn() {} },
  });
  const oauth = createMiraOAuthService({
    appId: APP_ID,
    publicOrigin: PUBLIC_ORIGIN,
    authOrigin: AUTH_ORIGIN,
    stateDir,
    now: clock.now,
    fetchImpl: createAuthFetch(clock, { revoked }),
    logger: { info() {}, warn() {} },
  });

  const api = createManagementApi({
    scheduler: { async listSchedules() { return []; } },
    host: "127.0.0.1",
    port: 0,
    stateDir,
    now,
    publicOrigin: PUBLIC_ORIGIN,
    oauth,
    conversation,
    askService,
    logger: { info() {}, warn() {} },
    shutdownTimeoutMs: 300,
  });
  const address = await api.start();
  addCleanupStop(t, () => api.stop().catch(() => {}));

  async function request(method, path, { headers = {}, body } = {}) {
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(5_000), redirect: "manual" };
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
    return { status: response.status, headers: response.headers, body: json, text, setCookies: setCookies(response) };
  }

  async function login(code) {
    const start = await request("GET", "/oauth/start");
    assert.equal(start.status, 302);
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const callback = await request("GET", `/oauth/callback?state=${state}&code=${code}`);
    assert.equal(callback.status, 302, JSON.stringify(callback.body));
    const sessionId = readCookieValue(callback.setCookies, OAUTH_SESSION_COOKIE);
    const csrfToken = readCookieValue(callback.setCookies, OAUTH_CSRF_COOKIE);
    assert.ok(sessionId, "login must issue a session cookie");
    assert.ok(csrfToken, "login must issue a CSRF cookie");
    return { sessionId, csrfToken, callback };
  }

  return {
    dir,
    stateDir,
    clock,
    revoked,
    api,
    address,
    conversationStore,
    memoryStore,
    request,
    login,
  };
}

async function createConversation(harness, session, extra = {}) {
  return await harness.request("POST", "/v1/conversations", {
    headers: {
      cookie: cookieHeader(session),
      origin: PUBLIC_ORIGIN,
      "x-csrf-token": session.csrfToken,
    },
    body: {},
    ...extra,
  });
}

test("AGT-118 login sets HttpOnly session + readable CSRF cookies and refreshes them on activity", async (t) => {
  const harness = await startHarness(t);
  const { sessionId, csrfToken, callback } = await harness.login("alice");

  const sessionCookie = callback.setCookies.find((value) => value.startsWith(`${OAUTH_SESSION_COOKIE}=`));
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /Secure/);
  assert.match(sessionCookie, /SameSite=Lax/);
  assert.match(sessionCookie, /Path=\//);
  assert.match(sessionCookie, /Max-Age=\d+/);
  assert.equal(sessionCookie.includes(LOGINS.alice.token), false);

  const csrfCookie = callback.setCookies.find((value) => value.startsWith(`${OAUTH_CSRF_COOKIE}=`));
  assert.equal(csrfCookie.includes("HttpOnly"), false, "the CSRF cookie must be readable by same-origin JS");
  assert.match(csrfCookie, /Secure/);
  assert.match(csrfCookie, /SameSite=Lax/);

  const headers = { cookie: cookieHeader({ sessionId, csrfToken }) };
  const first = await harness.request("GET", "/oauth/session", { headers });
  assert.equal(first.status, 200);
  assert.equal(first.body.subject, ACCOUNT_A);
  assert.equal(JSON.stringify(first.body).includes(LOGINS.alice.token), false);
  const renewed = readCookieValue(first.setCookies, OAUTH_SESSION_COOKIE);
  assert.equal(renewed, sessionId);

  // 25 minutes of activity still uses the same session; the idle window slides.
  harness.clock.advance(25 * 60_000);
  const alive = await harness.request("GET", "/oauth/session", { headers });
  assert.equal(alive.status, 200);

  // Another 25 minutes of inactivity from the last touch is still inside 30m.
  harness.clock.advance(25 * 60_000);
  const stillAlive = await harness.request("GET", "/oauth/session", { headers });
  assert.equal(stillAlive.status, 200);

  // 31 minutes idle expires the local session even before the token expiry.
  harness.clock.advance(31 * 60_000);
  const idleExpired = await harness.request("GET", "/oauth/session", { headers });
  assert.equal(idleExpired.status, 401);
  assert.equal(idleExpired.body.error, "authentication_required");
});

test("AGT-118 the Mira ID token expiry remains the absolute session cap", async (t) => {
  const harness = await startHarness(t);
  const session = await harness.login("short");
  const headers = { cookie: cookieHeader(session) };

  assert.equal((await harness.request("GET", "/oauth/session", { headers })).status, 200);
  harness.clock.advance(31_000);
  const expired = await harness.request("GET", "/oauth/session", { headers });
  assert.equal(expired.status, 401);
});

test("AGT-118 browser session authenticates conversation and memory endpoints without a bearer", async (t) => {
  const harness = await startHarness(t);
  const session = await harness.login("alice");
  const headers = { cookie: cookieHeader(session) };

  const list = await harness.request("GET", "/v1/conversations", { headers });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(list.body.data.conversations, []);

  const created = await createConversation(harness, session);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.ok(created.body.data.conversationId);

  const memory = await harness.request("GET", "/v1/memory", { headers });
  assert.equal(memory.status, 200);
  assert.deepEqual(memory.body.data.memory, []);
});

test("AGT-118 browser session can follow a conversation turn's ask run", async (t) => {
  const harness = await startHarness(t);
  const session = await harness.login("alice");
  const cookie = cookieHeader(session);
  const conversation = (await createConversation(harness, session)).body.data;

  const appended = await harness.request(
    "POST",
    `/v1/conversations/${conversation.conversationId}/messages`,
    {
      headers: { cookie, origin: PUBLIC_ORIGIN, "x-csrf-token": session.csrfToken },
      body: { content: "浏览器消息" },
    },
  );
  assert.equal(appended.status, 202, JSON.stringify(appended.body));

  const deadline = Date.now() + 2_000;
  let run = null;
  let last = null;
  while (Date.now() < deadline) {
    const response = await harness.request("GET", `/v1/ask/${appended.body.data.runId}`, {
      headers: { cookie },
    });
    last = response;
    if (response.status === 200 && ["done", "error", "cancelled"].includes(response.body?.data?.status)) {
      run = response.body.data;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(run, `the conversation run must settle for the browser session: ${last?.status} ${last?.text}`);
  assert.equal(run.status, "done");

  // A different browser account cannot read that run.
  const bob = await harness.login("bob");
  const forbidden = await harness.request("GET", `/v1/ask/${appended.body.data.runId}`, {
    headers: { cookie: cookieHeader(bob) },
  });
  assert.equal(forbidden.status, 404);
});

test("AGT-118 unauthenticated and bare-session access is 401, never an empty success", async (t) => {
  const harness = await startHarness(t);

  for (const path of ["/v1/conversations", "/v1/memory"]) {
    const anonymous = await harness.request("GET", path);
    assert.equal(anonymous.status, 401, path);
    assert.equal(anonymous.body.error.code, "unauthenticated");

    const bare = await harness.request("GET", path, {
      headers: { authorization: "Bearer mcs_v1.abcdefgh12345678" },
    });
    assert.equal(bare.status, 401, path);
  }
});

test("AGT-118 writes require the exact Origin and double-submit CSRF token with no side effect", async (t) => {
  const harness = await startHarness(t);
  const session = await harness.login("alice");
  const cookie = cookieHeader(session);

  const missingCsrf = await harness.request("POST", "/v1/conversations", {
    headers: { cookie, origin: PUBLIC_ORIGIN },
    body: {},
  });
  assert.equal(missingCsrf.status, 403);

  const missingCookie = await harness.request("POST", "/v1/conversations", {
    headers: {
      cookie: `${OAUTH_SESSION_COOKIE}=${session.sessionId}`,
      origin: PUBLIC_ORIGIN,
      "x-csrf-token": session.csrfToken,
    },
    body: {},
  });
  assert.equal(missingCookie.status, 403);

  const wrongCsrf = await harness.request("POST", "/v1/conversations", {
    headers: { cookie, origin: PUBLIC_ORIGIN, "x-csrf-token": "wrong-token" },
    body: {},
  });
  assert.equal(wrongCsrf.status, 403);

  const wrongOrigin = await harness.request("POST", "/v1/conversations", {
    headers: { cookie, origin: "https://evil.example", "x-csrf-token": session.csrfToken },
    body: {},
  });
  assert.equal(wrongOrigin.status, 403);

  const missingOrigin = await harness.request("POST", "/v1/conversations", {
    headers: { cookie, "x-csrf-token": session.csrfToken },
    body: {},
  });
  assert.equal(missingOrigin.status, 403);

  assert.deepEqual(await harness.conversationStore.listConversations(ACCOUNT_A), []);

  const allowed = await createConversation(harness, session);
  assert.equal(allowed.status, 201, JSON.stringify(allowed.body));
  assert.equal((await harness.conversationStore.listConversations(ACCOUNT_A)).length, 1);
});

test("AGT-118 accountId comes only from the session subject; body and header fields are ignored", async (t) => {
  const harness = await startHarness(t);
  const session = await harness.login("bob");

  const spoofed = await harness.request("POST", "/v1/conversations", {
    headers: {
      cookie: cookieHeader(session),
      origin: PUBLIC_ORIGIN,
      "x-csrf-token": session.csrfToken,
      "x-cloud-account-id": ACCOUNT_A,
    },
    body: { accountId: ACCOUNT_A, title: "spoofed" },
  });
  assert.equal(spoofed.status, 201, JSON.stringify(spoofed.body));
  const conversationId = spoofed.body.data.conversationId;

  assert.equal((await harness.conversationStore.getConversation(ACCOUNT_A, conversationId)), null);
  assert.ok(await harness.conversationStore.getConversation(ACCOUNT_B, conversationId));
});

test("AGT-118 two browser accounts never read each other's conversations, messages or memory", async (t) => {
  const harness = await startHarness(t);
  const alice = await harness.login("alice");
  const bob = await harness.login("bob");
  const aliceHeaders = { cookie: cookieHeader(alice) };
  const bobHeaders = { cookie: cookieHeader(bob) };

  const aliceConversation = (await createConversation(harness, alice)).body.data;
  await harness.conversationStore.appendMessage({
    accountId: ACCOUNT_A,
    conversationId: aliceConversation.conversationId,
    role: "user",
    content: "A 的私有消息",
    status: "done",
  });
  const bobConversation = (await createConversation(harness, bob)).body.data;

  const aliceMemory = await harness.memoryStore.create({ accountId: ACCOUNT_A, content: "A 的私有记忆" });
  const bobMemory = await harness.memoryStore.create({ accountId: ACCOUNT_B, content: "B 的私有记忆" });

  const aliceList = await harness.request("GET", "/v1/conversations", { headers: aliceHeaders });
  assert.deepEqual(
    aliceList.body.data.conversations.map((entry) => entry.conversationId),
    [aliceConversation.conversationId],
  );
  const bobList = await harness.request("GET", "/v1/conversations", { headers: bobHeaders });
  assert.deepEqual(
    bobList.body.data.conversations.map((entry) => entry.conversationId),
    [bobConversation.conversationId],
  );

  const aliceMessages = await harness.request(
    "GET",
    `/v1/conversations/${aliceConversation.conversationId}/messages`,
    { headers: aliceHeaders },
  );
  assert.equal(aliceMessages.status, 200);
  assert.equal(aliceMessages.body.data.messages[0].content, "A 的私有消息");

  const bobOnAlice = await harness.request(
    "GET",
    `/v1/conversations/${aliceConversation.conversationId}/messages`,
    { headers: bobHeaders },
  );
  assert.equal(bobOnAlice.status, 404);

  const aliceMemoryList = await harness.request("GET", "/v1/memory", { headers: aliceHeaders });
  assert.deepEqual(aliceMemoryList.body.data.memory.map((entry) => entry.memoryId), [aliceMemory.memoryId]);
  const bobMemoryList = await harness.request("GET", "/v1/memory", { headers: bobHeaders });
  assert.deepEqual(bobMemoryList.body.data.memory.map((entry) => entry.memoryId), [bobMemory.memoryId]);

  const bobDeletesAlice = await harness.request("DELETE", `/v1/memory/${aliceMemory.memoryId}`, {
    headers: { ...bobHeaders, origin: PUBLIC_ORIGIN, "x-csrf-token": bob.csrfToken },
  });
  assert.equal(bobDeletesAlice.status, 404);
  assert.ok(await harness.memoryStore.get(ACCOUNT_A, aliceMemory.memoryId));
});

test("AGT-118 logout clears cookies, revokes the Mira ID application session and invalidates old credentials", async (t) => {
  const harness = await startHarness(t);
  const session = await harness.login("alice");
  const headers = { cookie: cookieHeader(session) };

  assert.equal((await harness.request("GET", "/v1/conversations", { headers })).status, 200);

  const logout = await harness.request("POST", "/oauth/logout", {
    headers: {
      cookie: cookieHeader(session),
      origin: PUBLIC_ORIGIN,
      "x-csrf-token": session.csrfToken,
    },
  });
  assert.equal(logout.status, 204);
  const cleared = logout.setCookies;
  assert.ok(cleared.some((value) => value.startsWith(`${OAUTH_SESSION_COOKIE}=`) && /Max-Age=0/.test(value)));
  assert.ok(cleared.some((value) => value.startsWith(`${OAUTH_CSRF_COOKIE}=`) && /Max-Age=0/.test(value)));
  assert.deepEqual(harness.revoked, [LOGINS.alice.token]);

  assert.equal((await harness.request("GET", "/oauth/session", { headers })).status, 401);
  assert.equal((await harness.request("GET", "/v1/conversations", { headers })).status, 401);
});

test("AGT-118 logout still revokes the Mira ID session after the local idle window lapsed", async (t) => {
  const harness = await startHarness(t);
  const session = await harness.login("alice");
  harness.clock.advance(31 * 60_000);

  const logout = await harness.request("POST", "/oauth/logout", {
    headers: {
      cookie: cookieHeader(session),
      origin: PUBLIC_ORIGIN,
      "x-csrf-token": session.csrfToken,
    },
  });
  assert.equal(logout.status, 204);
  assert.deepEqual(harness.revoked, [LOGINS.alice.token]);
  assert.equal((await harness.request("GET", "/oauth/session", {
    headers: { cookie: cookieHeader(session) },
  })).status, 401);
});

test("AGT-118 the login page is served same-origin and never exposes the application token", async (t) => {
  const harness = await startHarness(t);
  const page = await harness.request("GET", "/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(page.text, /Mira ID/);
  assert.equal(page.text.includes(LOGINS.alice.token), false);
  assert.equal(page.text.includes("mas_v1."), false);
  assert.equal(page.text.includes("localStorage"), false);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'/);
});

test("AGT-118 a browser callback failure redirects to a readable login error", async (t) => {
  const harness = await startHarness(t);
  const response = await harness.request("GET", "/oauth/callback?state=bad", {
    headers: { accept: "text/html,application/xhtml+xml" },
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/?login_error=invalid_request");

  // Non-browser clients keep the machine-readable JSON contract.
  const json = await harness.request("GET", "/oauth/callback?state=bad");
  assert.equal(json.status, 400);
  assert.equal(json.body.error, "invalid_request");
});

test("AGT-118 gateway exposes the login page and delegates browser/ticket API identities without owner escalation", async (t) => {
  const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
  const forwarded = [];
  const gateway = createOwnerGateway({
    config,
    authorize: async () => ({ status: 401 }),
    requestAgent: async ({ path, method, body, headers }) => {
      forwarded.push({ path, method, headers, body });
      if (path === "/") {
        return {
          status: 200,
          data: Buffer.from("<html>login</html>"),
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src *; script-src 'unsafe-eval' https://evil.example",
          },
        };
      }
      if (path.startsWith("/oauth/callback")) {
        return {
          status: 302,
          data: Buffer.alloc(0),
          headers: { location: "/?login_error=invalid_request" },
        };
      }
      return { status: 200, data: Buffer.from(JSON.stringify({ ok: true })) };
    },
    requestAgentStream: async ({ path, headers, res }) => {
      forwarded.push({ path, method: "STREAM", headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return { status: 200 };
    },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal(forwarded.at(-1).path, "/");
  assert.equal(page.headers.get("content-security-policy"), WEB_CONTENT_SECURITY_POLICY);
  assert.equal(page.headers.get("content-security-policy").includes("evil.example"), false);

  // A browser callback failure keeps a controlled redirect and sees Accept.
  const failedLogin = await fetch(`${base}/oauth/callback?state=${"S".repeat(43)}`, {
    redirect: "manual",
    headers: { accept: "text/html,application/xhtml+xml" },
  });
  assert.equal(failedLogin.status, 302);
  assert.equal(failedLogin.headers.get("location"), "/?login_error=invalid_request");
  assert.equal(forwarded.at(-1).headers.accept, "text/html,application/xhtml+xml");

  const conversationId = "c-20261212T050000-abc123";
  const cookie = `${OAUTH_SESSION_COOKIE}=${"S".repeat(43)}; ${OAUTH_CSRF_COOKIE}=${"C".repeat(43)}`;

  const read = await fetch(`${base}/v1/conversations/${conversationId}/messages`, {
    headers: { cookie },
  });
  assert.equal(read.status, 200);
  const readForward = forwarded.at(-1);
  assert.equal(readForward.headers.cookie, cookie);
  assert.equal(readForward.headers["x-cloud-account-id"], undefined);
  assert.equal(readForward.headers.authorization, undefined);

  const noCsrf = await fetch(`${base}/v1/conversations`, {
    method: "POST",
    headers: { cookie, origin: PUBLIC_ORIGIN, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(noCsrf.status, 403);
  const before = forwarded.length;

  const allowed = await fetch(`${base}/v1/conversations`, {
    method: "POST",
    headers: {
      cookie,
      origin: PUBLIC_ORIGIN,
      "x-csrf-token": "C".repeat(43),
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(allowed.status, 200);
  assert.equal(forwarded.length, before + 1);
  assert.equal(forwarded.at(-1).headers["x-csrf-token"], "C".repeat(43));
  assert.equal(forwarded.at(-1).headers["x-cloud-account-id"], undefined);

  const ticket = `Bearer ${"a".repeat(43)}.${"b".repeat(43)}.${"c".repeat(43)}`;
  const ticketRead = await fetch(`${base}/v1/conversations/${conversationId}`, {
    headers: { authorization: ticket },
  });
  assert.equal(ticketRead.status, 200);
  assert.equal(forwarded.at(-1).headers.authorization, ticket);
  assert.equal(forwarded.at(-1).headers.cookie, undefined);
  assert.equal(forwarded.at(-1).headers["x-cloud-account-id"], undefined);

  // Memory list accepts the full documented 1..200 limit range through the gateway.
  for (const limit of [1, 99, 100, 199, 200]) {
    const memoryRead = await fetch(`${base}/v1/memory?limit=${limit}`, { headers: { cookie } });
    assert.equal(memoryRead.status, 200, `memory limit ${limit}`);
    assert.equal(forwarded.at(-1).path, `/v1/memory?limit=${limit}`);
  }
  const forwardedBeforeRejected = forwarded.length;
  for (const limit of [0, 201, "abc"]) {
    const rejected = await fetch(`${base}/v1/memory?limit=${limit}`, { headers: { cookie } });
    assert.equal(rejected.status, 404, `memory limit ${limit}`);
  }
  assert.equal(forwarded.length, forwardedBeforeRejected);

  // Owner-only management remains bearer-gated.
  assert.equal((await fetch(`${base}/v1/status`)).status, 401);
});

test("AGT-118 gateway applies the same cookie write policy to logout and business operations", async (t) => {
  const requests = [];
  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    requestAgent: async ({ path }) => {
      requests.push(path);
      return { status: 204, headers: {}, data: Buffer.alloc(0) };
    },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());
  const session = `${OAUTH_SESSION_COOKIE}=${"S".repeat(43)}`;
  const token = "C".repeat(43);
  const valid = { cookie: `${session}; ${OAUTH_CSRF_COOKIE}=${token}`, origin: PUBLIC_ORIGIN, "x-csrf-token": token };
  for (const path of ["/oauth/logout", "/v1/conversations"]) {
    for (const headers of [
      { ...valid, cookie: session },
      { cookie: valid.cookie, origin: valid.origin },
      { ...valid, "x-csrf-token": "X".repeat(43) },
      { ...valid, origin: "https://other.invalid" },
      { cookie: valid.cookie, "x-csrf-token": token },
    ]) {
      const rejected = await fetch(base + path, { method: "POST", headers });
      assert.equal(rejected.status, 403);
    }
  }
  assert.deepEqual(requests, []);
  const logout = await fetch(base + "/oauth/logout", { method: "POST", headers: valid });
  assert.equal(logout.status, 204);
  assert.deepEqual(requests, ["/oauth/logout"]);
});
