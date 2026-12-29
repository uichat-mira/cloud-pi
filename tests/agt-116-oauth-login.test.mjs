/**
 * AGT-116: Mira ID application OAuth V1 (authorization code + PKCE S256).
 *
 * The real loopback HTTP server, OAuth service, gateway and filesystem state
 * are exercised. Only the Mira ID token / application-session / logout HTTP
 * endpoints are injected; no real credential or network is used.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManagementApi } from "../src/api/index.mjs";
import { createOwnerGateway, loadOwnerGatewayConfig } from "../src/api/owner-gateway.mjs";
import {
  MIRA_OAUTH_APPLICATION_SESSION_PATH,
  MIRA_OAUTH_AUTHORIZE_PATH,
  MIRA_OAUTH_ISSUER,
  MIRA_OAUTH_LOGOUT_PATH,
  MIRA_OAUTH_TOKEN_PATH,
  OAUTH_CSRF_COOKIE,
  OAUTH_SESSION_COOKIE,
  readCookie,
} from "../src/mira/oauth.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const PUBLIC_ORIGIN = "https://pi.6260381.xyz";
const AUTH_ORIGIN = "https://cloud-auth.tomzlab.cn";
const CALLBACK = `${PUBLIC_ORIGIN}/oauth/callback`;
const CLIENT_ID = "cloud-pi-6260381";
const APP_ID = "cloud-pi-abcdef0123456789";
const APP_SECRET = "0123456789abcdef0123456789abcdef";
const ACCESS_TOKEN = "mas_v1.abcdefghijklmnopqrstuvwxyz0123456789";

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "agt-116-"));
  useTempDir(t, dir);
  return dir;
}

function captureLogger() {
  const lines = [];
  return {
    lines,
    info(message) {
      lines.push(String(message));
    },
    warn(message) {
      lines.push(String(message));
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

function createAuthFetch({ token, session, logout = 204 } = {}) {
  const calls = [];
  async function fetchImpl(url, init = {}) {
    const call = {
      url,
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: typeof init.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    if (url === `${AUTH_ORIGIN}${MIRA_OAUTH_TOKEN_PATH}`) {
      return token instanceof Error ? Promise.reject(token) : jsonResponse(token);
    }
    if (url === `${AUTH_ORIGIN}${MIRA_OAUTH_APPLICATION_SESSION_PATH}`) {
      return session instanceof Error ? Promise.reject(session) : jsonResponse(session);
    }
    if (url === `${AUTH_ORIGIN}${MIRA_OAUTH_LOGOUT_PATH}`) {
      if (logout instanceof Error) throw logout;
      return { status: logout };
    }
    return jsonResponse({ error: "not_found" }, 404);
  }
  return { calls, fetchImpl };
}

function tokenPayload(clock, overrides = {}) {
  return {
    access_token: ACCESS_TOKEN,
    token_type: "Bearer",
    expires_in: 3600,
    expiresAt: new Date(clock() + 3_600_000).toISOString(),
    issuer: MIRA_OAUTH_ISSUER,
    subject: "account-tzt",
    audience: CLIENT_ID,
    appId: APP_ID,
    ...overrides,
  };
}

function sessionPayload(clock, overrides = {}) {
  return {
    issuer: MIRA_OAUTH_ISSUER,
    subject: "account-tzt",
    audience: CLIENT_ID,
    appId: APP_ID,
    expiresAt: new Date(clock() + 3_600_000).toISOString(),
    ...overrides,
  };
}

function createClock(iso) {
  let value = Date.parse(iso);
  return {
    now: () => value,
    advance(ms) {
      value += ms;
    },
  };
}

async function startApi(t, { auth, clock = createClock("2026-12-11T04:00:00Z"), stateDir } = {}) {
  const dir = stateDir ?? (await tempDir(t));
  const logger = captureLogger();
  const scheduler = { async listSchedules() { return []; } };
  const api = createManagementApi({
    scheduler,
    stateDir: dir,
    host: "127.0.0.1",
    port: 0,
    applicationIdentity: { appId: APP_ID, appSecret: APP_SECRET },
    publicOrigin: PUBLIC_ORIGIN,
    oauthAuthOrigin: AUTH_ORIGIN,
    oauthFetch: auth.fetchImpl,
    now: clock.now,
    logger,
    shutdownTimeoutMs: 200,
  });
  const address = await api.start();
  addCleanupStop(t, () => api.stop());
  return {
    api,
    clock,
    dir,
    logger,
    base: address.url.replace(/\/v1$/, ""),
    oauthDir: join(dir, "oauth"),
  };
}

async function pendingState(oauthDir, state) {
  return JSON.parse(await readFile(join(oauthDir, `pending-${state}.json`), "utf8"));
}

async function sessionFiles(oauthDir) {
  return (await readdir(oauthDir)).filter((name) => name.startsWith("session-")).sort();
}

function cookieFrom(response) {
  const header = response.headers.get("set-cookie") ?? "";
  const match = new RegExp(`${OAUTH_SESSION_COOKIE}=([^;]+)`).exec(header);
  return { header, sessionId: match?.[1] ?? null };
}

function browserHeaders(login) {
  const cookie = login.headers.getSetCookie().map((line) => line.split(";", 1)[0]).join("; ");
  const csrf = readCookie(cookie, OAUTH_CSRF_COOKIE);
  assert.ok(csrf);
  return { cookie, origin: PUBLIC_ORIGIN, "x-csrf-token": csrf };
}

async function loggedIn(t, { clock = createClock("2026-12-11T04:00:00Z"), ...options } = {}) {
  const auth = createAuthFetch({ token: tokenPayload(clock.now), session: sessionPayload(clock.now), ...options });
  const api = await startApi(t, { auth, clock });
  const start = await fetch(`${api.base}/oauth/start`, { redirect: "manual" });
  const state = startUrl(start).searchParams.get("state");
  const login = await fetch(`${api.base}/oauth/callback?state=${state}&code=abc`, { redirect: "manual" });
  assert.equal(login.status, 302);
  return { ...api, auth, login, headers: browserHeaders(login) };
}

function startUrl(response) {
  return new URL(response.headers.get("location"));
}

test("AGT-116 /oauth/start redirects with a complete S256 authorize request", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch();
  const { base, oauthDir } = await startApi(t, { auth, clock });

  const response = await fetch(`${base}/oauth/start`, { redirect: "manual" });
  assert.equal(response.status, 302);
  const location = startUrl(response);
  assert.equal(location.origin, AUTH_ORIGIN);
  assert.equal(location.pathname, MIRA_OAUTH_AUTHORIZE_PATH);
  const params = location.searchParams;
  assert.equal(params.get("response_type"), "code");
  assert.equal(params.get("client_id"), CLIENT_ID);
  assert.equal(params.get("redirect_uri"), CALLBACK);
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.equal(params.get("state")?.length, 43);
  assert.equal(params.get("code_challenge")?.length, 43);

  const pending = await pendingState(oauthDir, params.get("state"));
  assert.equal(pending.state, params.get("state"));
  assert.equal(pending.redirectUri, CALLBACK);
  assert.equal(pending.createdAt, clock.now());
  assert.equal(
    params.get("code_challenge"),
    createHash("sha256").update(pending.verifier, "utf8").digest("base64url"),
  );
});

test("AGT-116 two concurrent login starts keep independent state and verifiers", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch();
  const { base, oauthDir } = await startApi(t, { auth, clock });

  const [first, second] = await Promise.all([
    fetch(`${base}/oauth/start`, { redirect: "manual" }),
    fetch(`${base}/oauth/start`, { redirect: "manual" }),
  ]);
  const firstParams = startUrl(first).searchParams;
  const secondParams = startUrl(second).searchParams;
  assert.notEqual(firstParams.get("state"), secondParams.get("state"));
  assert.notEqual(firstParams.get("code_challenge"), secondParams.get("code_challenge"));

  const firstPending = await pendingState(oauthDir, firstParams.get("state"));
  const secondPending = await pendingState(oauthDir, secondParams.get("state"));
  assert.notEqual(firstPending.verifier, secondPending.verifier);
  assert.equal(
    firstParams.get("code_challenge"),
    createHash("sha256").update(firstPending.verifier, "utf8").digest("base64url"),
  );
  assert.equal(
    secondParams.get("code_challenge"),
    createHash("sha256").update(secondPending.verifier, "utf8").digest("base64url"),
  );
  assert.equal(auth.calls.length, 0);
});

test("AGT-116 callback state must exist, be fresh and be single-use with zero token calls on failure", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch({ token: tokenPayload(clock.now), session: sessionPayload(clock.now) });
  const { base } = await startApi(t, { auth, clock });

  const missing = await fetch(`${base}/oauth/callback`, { redirect: "manual" });
  assert.equal(missing.status, 400);
  const unknown = await fetch(`${base}/oauth/callback?state=${"A".repeat(43)}&code=abc`, { redirect: "manual" });
  assert.equal(unknown.status, 400);
  assert.equal(auth.calls.filter((call) => call.url.endsWith(MIRA_OAUTH_TOKEN_PATH)).length, 0);

  const start = await fetch(`${base}/oauth/start`, { redirect: "manual" });
  const state = startUrl(start).searchParams.get("state");
  clock.advance(10 * 60_000 + 1);
  const expired = await fetch(`${base}/oauth/callback?state=${state}&code=abc`, { redirect: "manual" });
  assert.equal(expired.status, 400);
  assert.equal(auth.calls.filter((call) => call.url.endsWith(MIRA_OAUTH_TOKEN_PATH)).length, 0);

  clock.advance(-(10 * 60_000 + 1));
  const freshStart = await fetch(`${base}/oauth/start`, { redirect: "manual" });
  const freshState = startUrl(freshStart).searchParams.get("state");
  const success = await fetch(`${base}/oauth/callback?state=${freshState}&code=abc`, { redirect: "manual" });
  assert.equal(success.status, 302);
  assert.equal(auth.calls.filter((call) => call.url.endsWith(MIRA_OAUTH_TOKEN_PATH)).length, 1);

  const replay = await fetch(`${base}/oauth/callback?state=${freshState}&code=abc`, { redirect: "manual" });
  assert.equal(replay.status, 400);
  assert.equal(auth.calls.filter((call) => call.url.endsWith(MIRA_OAUTH_TOKEN_PATH)).length, 1);
});

test("AGT-116 token exchange body has exactly the five allowed fields and no secret", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch({ token: tokenPayload(clock.now), session: sessionPayload(clock.now) });
  const { base, oauthDir } = await startApi(t, { auth, clock });

  const start = await fetch(`${base}/oauth/start`, { redirect: "manual" });
  const state = startUrl(start).searchParams.get("state");
  const pending = await pendingState(oauthDir, state);
  const response = await fetch(`${base}/oauth/callback?state=${state}&code=the-one-time-code`, { redirect: "manual" });
  assert.equal(response.status, 302);

  const exchange = auth.calls.find((call) => call.url.endsWith(MIRA_OAUTH_TOKEN_PATH));
  assert.equal(exchange.method, "POST");
  assert.match(exchange.headers["content-type"], /^application\/x-www-form-urlencoded/);
  const fields = [...new URLSearchParams(exchange.body).entries()];
  assert.deepEqual(fields.map(([key]) => key).sort(), [
    "client_id",
    "code",
    "code_verifier",
    "grant_type",
    "redirect_uri",
  ]);
  const body = new URLSearchParams(exchange.body);
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("client_id"), CLIENT_ID);
  assert.equal(body.get("redirect_uri"), CALLBACK);
  assert.equal(body.get("code"), "the-one-time-code");
  assert.equal(body.get("code_verifier"), pending.verifier);
  assert.equal(exchange.body.includes("client_secret"), false);
  assert.equal(exchange.body.includes("installation_id"), false);
  assert.equal(exchange.body.includes("platform"), false);
});

test("AGT-116 mismatched or expired token claims are rejected and leave no session", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const invalid = [
    { name: "issuer", token: tokenPayload(clock.now, { issuer: "mira:another" }) },
    { name: "audience", token: tokenPayload(clock.now, { audience: "another-client" }) },
    { name: "appId", token: tokenPayload(clock.now, { appId: "cloud-pi-other000000" }) },
    { name: "expired", token: tokenPayload(clock.now, { expiresAt: new Date(clock.now() - 1_000).toISOString() }) },
  ];

  for (const entry of invalid) {
    const auth = createAuthFetch({
      token: entry.token,
      session: sessionPayload(clock.now, {
        issuer: entry.token.issuer,
        audience: entry.token.audience,
        appId: entry.token.appId,
      }),
    });
    const { base, oauthDir } = await startApi(t, { auth, clock });
    const start = await fetch(`${base}/oauth/start`, { redirect: "manual" });
    const state = startUrl(start).searchParams.get("state");
    const response = await fetch(`${base}/oauth/callback?state=${state}&code=abc`, { redirect: "manual" });
    assert.equal(response.status, 400, entry.name);
    assert.deepEqual(await sessionFiles(oauthDir), [], entry.name);
    const entries = await readdir(oauthDir);
    assert.equal(entries.some((name) => name.includes(state)), false, entry.name);
  }
});

test("AGT-116 success sets a secure cookie, stores the token server-side and never exposes it", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch({ token: tokenPayload(clock.now), session: sessionPayload(clock.now) });
  const { base, dir, logger, oauthDir } = await startApi(t, { auth, clock });

  const start = await fetch(`${base}/oauth/start`, { redirect: "manual" });
  const state = startUrl(start).searchParams.get("state");
  const login = await fetch(`${base}/oauth/callback?state=${state}&code=abc`, { redirect: "manual" });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get("location"), "/");
  const cookie = cookieFrom(login);
  assert.ok(cookie.sessionId);
  assert.match(cookie.header, /HttpOnly/);
  assert.match(cookie.header, /Secure/);
  assert.match(cookie.header, /SameSite=Lax/);
  assert.match(cookie.header, /Path=\//);
  assert.equal(cookie.header.includes(ACCESS_TOKEN), false);
  assert.equal(await login.text(), "");

  const files = await sessionFiles(oauthDir);
  assert.equal(files.length, 1);
  const stored = JSON.parse(await readFile(join(oauthDir, files[0]), "utf8"));
  assert.equal(stored.accessToken, ACCESS_TOKEN);
  assert.equal(stored.subject, "account-tzt");
  assert.equal(stored.appId, APP_ID);
  assert.ok(Date.parse(stored.expiresAt) <= clock.now() + 3_600_000);
  assert.ok(Date.parse(stored.expiresAt) <= Date.parse(tokenPayload(clock.now).expiresAt));

  const session = await fetch(`${base}/oauth/session`, {
    headers: { cookie: `${OAUTH_SESSION_COOKIE}=${cookie.sessionId}` },
  });
  assert.equal(session.status, 200);
  const body = await session.json();
  assert.deepEqual(Object.keys(body).sort(), ["appId", "expiresAt", "subject"]);
  assert.equal(body.subject, "account-tzt");
  assert.equal(body.appId, APP_ID);
  assert.equal(JSON.stringify(body).includes(ACCESS_TOKEN), false);

  const stateEntries = await readdir(oauthDir);
  assert.equal(stateEntries.some((name) => name.startsWith(`pending-${state}`)), false);
  const logs = logger.lines.join("\n");
  assert.equal(logs.includes(ACCESS_TOKEN), false);
  assert.equal(logs.includes("abc"), false);

  const allText = JSON.stringify({ headers: [...session.headers], body });
  assert.equal(allText.includes(ACCESS_TOKEN), false);
  const identityFile = join(dir, "app-identity.json");
  await assert.rejects(readFile(identityFile, "utf8"), /ENOENT/);
});

test("AGT-116 logout revokes the Mira ID session and clears local state and cookie", async (t) => {
  const { base, oauthDir, headers, auth } = await loggedIn(t);
  assert.equal((await sessionFiles(oauthDir)).length, 1);

  const logout = await fetch(`${base}/oauth/logout`, { method: "POST", headers });
  assert.equal(logout.status, 204);
  const cleared = cookieFrom(logout);
  assert.match(cleared.header, /Max-Age=0/);
  assert.deepEqual(await sessionFiles(oauthDir), []);

  const revoke = auth.calls.find((call) => call.url.endsWith(MIRA_OAUTH_LOGOUT_PATH));
  assert.equal(revoke.method, "POST");
  assert.equal(revoke.headers.authorization, `Bearer ${ACCESS_TOKEN}`);

  const after = await fetch(`${base}/oauth/session`, { headers });
  assert.equal(after.status, 401);
  const repeat = await fetch(`${base}/oauth/logout`, { method: "POST", headers });
  assert.equal(repeat.status, 204);
  assert.equal(auth.calls.filter((call) => call.url.endsWith(MIRA_OAUTH_LOGOUT_PATH)).length, 1);
});

test("AGT-116 confirmation can shorten both cookie and stored lifetime but never extend the cap", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const session = sessionPayload(clock.now, { expiresAt: new Date(clock.now() + 90_000).toISOString() });
  const { base, headers, login, oauthDir } = await loggedIn(t, { clock, session });
  assert.match(cookieFrom(login).header, /Max-Age=90\b/);
  session.expiresAt = new Date(clock.now() + 30_000).toISOString();
  const shorter = await fetch(`${base}/oauth/session`, { headers });
  assert.equal((await shorter.json()).expiresAt, session.expiresAt);
  assert.match(cookieFrom(shorter).header, /Max-Age=30\b/);
  session.expiresAt = new Date(clock.now() + 60_000).toISOString();
  clock.advance(30_000);
  assert.equal((await fetch(`${base}/oauth/session`, { headers })).status, 401);
  assert.deepEqual(await sessionFiles(oauthDir), []);
});

test("AGT-116 a failed remote confirmation neither deletes the session nor renews its idle window", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  let offline = false;
  const session = () => {
    if (offline) throw new Error("offline");
    return sessionPayload(clock.now);
  };
  const { base, headers, oauthDir } = await loggedIn(t, { clock, session });
  clock.advance(25 * 60_000);
  offline = true;
  const result = await fetch(`${base}/oauth/session`, { headers });
  assert.equal(result.status, 503);
  assert.equal(result.headers.has("set-cookie"), false);
  assert.equal((await sessionFiles(oauthDir)).length, 1);
  offline = false;
  clock.advance(6 * 60_000);
  assert.equal((await fetch(`${base}/oauth/session`, { headers })).status, 401);
});

test("AGT-116 a changed Mira ID identity invalidates the local session without switching accounts", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const session = sessionPayload(clock.now);
  const { base, headers, oauthDir } = await loggedIn(t, { clock, session });
  session.subject = "account-other";
  const result = await fetch(`${base}/oauth/session`, { headers });
  assert.equal(result.status, 401);
  assert.match(cookieFrom(result).header, /Max-Age=0/);
  assert.deepEqual(await sessionFiles(oauthDir), []);
});

test("AGT-116 logout wins over a pending application session confirmation", { timeout: 10_000 }, async (t) => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const clock = createClock("2026-12-11T04:00:00Z");
  let hold = false;
  async function session() {
    if (hold) {
      entered.resolve();
      await resume.promise;
    }
    return sessionPayload(clock.now);
  }
  const { base, headers, oauthDir } = await loggedIn(t, { clock, session });
  hold = true;
  const pending = fetch(`${base}/oauth/session`, { headers });
  await entered.promise;
  try {
    const logout = await fetch(`${base}/oauth/logout`, { method: "POST", headers, signal: AbortSignal.timeout(5_000) });
    assert.equal(logout.status, 204);
  } finally {
    resume.resolve();
  }
  const result = await pending;
  assert.equal(result.status, 401);
  assert.doesNotMatch(cookieFrom(result).header, /Max-Age=[1-9]/);
  assert.deepEqual(await sessionFiles(oauthDir), []);
});

test("AGT-116 unconfirmed remote logout still invalidates the local session", async (t) => {
  for (const logout of [503, new Error("offline")]) {
    const { base, headers, oauthDir } = await loggedIn(t, { logout });
    const result = await fetch(`${base}/oauth/logout`, { method: "POST", headers });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { remoteRevoked: false });
    assert.match(cookieFrom(result).header, /Max-Age=0/);
    assert.deepEqual(await sessionFiles(oauthDir), []);
    assert.equal((await fetch(`${base}/oauth/session`, { headers })).status, 401);
  }
});

test("AGT-116 a local storage failure keeps logout retryable", async (t) => {
  const { base, headers, auth, oauthDir } = await loggedIn(t);
  // A directory at the file path fails removal even when tests run as root.
  const file = join(oauthDir, (await sessionFiles(oauthDir))[0]);
  await rename(file, file + ".saved");
  await mkdir(file);
  const result = await fetch(`${base}/oauth/logout`, { method: "POST", headers });
  assert.equal(result.status, 503);
  assert.equal(result.headers.has("set-cookie"), false);
  assert.equal(auth.calls.some((call) => call.url.endsWith(MIRA_OAUTH_LOGOUT_PATH)), false);
  await rmdir(file);
  await rename(file + ".saved", file);
  assert.equal((await fetch(`${base}/oauth/logout`, { method: "POST", headers })).status, 204);
  assert.deepEqual(await sessionFiles(oauthDir), []);
});

test("AGT-116 gateway exposes OAuth publicly while keeping /v1 owner auth", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch({ token: tokenPayload(clock.now), session: sessionPayload(clock.now) });
  const agent = await startApi(t, { auth, clock });
  let authorizeCalls = 0;

  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    authorize: async () => {
      authorizeCalls += 1;
      return { status: 401 };
    },
    requestAgent: async ({ path, method, body, headers }) => {
      const response = await fetch(agent.base + path, {
        method,
        headers,
        body: body?.length ? body : undefined,
        redirect: "manual",
      });
      const data = Buffer.from(await response.arrayBuffer());
      const out = {};
      for (const [key, value] of response.headers) {
        if (key !== "set-cookie") out[key] = value;
      }
      const setCookie = response.headers.getSetCookie?.() ?? [];
      if (setCookie.length > 0) out["set-cookie"] = setCookie;
      return { status: response.status, data, headers: out };
    },
  });
  const gatewayBase = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const start = await fetch(`${gatewayBase}/oauth/start`, { redirect: "manual" });
  assert.equal(start.status, 302);
  assert.equal(startUrl(start).origin, AUTH_ORIGIN);
  assert.equal(authorizeCalls, 0);

  const state = startUrl(start).searchParams.get("state");
  const login = await fetch(`${gatewayBase}/oauth/callback?state=${state}&code=abc`, { redirect: "manual" });
  assert.equal(login.status, 302);
  assert.equal(login.headers.get("location"), "/");
  const cookie = cookieFrom(login);
  assert.ok(cookie.sessionId);

  const session = await fetch(`${gatewayBase}/oauth/session`, {
    headers: { cookie: `${OAUTH_SESSION_COOKIE}=${cookie.sessionId}` },
  });
  assert.equal(session.status, 200);
  assert.equal((await session.json()).subject, "account-tzt");

  const logout = await fetch(`${gatewayBase}/oauth/logout`, {
    method: "POST",
    headers: browserHeaders(login),
  });
  assert.equal(logout.status, 204);

  assert.equal((await fetch(`${gatewayBase}/v1/status`)).status, 401);
  assert.equal(authorizeCalls, 0);
  assert.equal((await fetch(`${gatewayBase}/oauth/callback`, { redirect: "manual" })).status, 400);
  assert.equal((await fetch(`${gatewayBase}/oauth/callback?state=bad`, { redirect: "manual" })).status, 400);
  assert.equal((await fetch(`${gatewayBase}/oauth/logout`, {
    method: "POST",
    headers: { origin: "https://evil.example" },
  })).status, 403);
});

test("AGT-116 OAuth rate limit is independent from the application discovery budget", async (t) => {
  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    authorize: async () => 200,
    requestAgent: async ({ path }) => {
      if (path === "/oauth/start") {
        return { status: 302, data: Buffer.alloc(0), headers: { location: `${AUTH_ORIGIN}/authorize` } };
      }
      return { status: 200, data: Buffer.from("{}") };
    },
    oauthRateLimit: { perIp: 1, global: 10, windowMs: 60_000 },
    publicRateLimit: { perIp: 10, global: 10, windowMs: 60_000 },
    now: () => 1_000,
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  assert.equal((await fetch(`${base}/oauth/start`, { redirect: "manual" })).status, 302);
  assert.equal((await fetch(`${base}/oauth/start`, { redirect: "manual" })).status, 429);
  assert.equal((await fetch(`${base}/.well-known/mira-application`)).status, 200);
});

function authorizeRedirect({ state, challenge, extra = {} }) {
  const url = new URL(`${AUTH_ORIGIN}${MIRA_OAUTH_AUTHORIZE_PATH}`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", CALLBACK);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  return url.href;
}

test("AGT-116 gateway allowlists redirect targets and falls back to /", async (t) => {
  const state = "S".repeat(43);
  const challenge = "C".repeat(43);
  const rejected = [
    "https://evil.example/",
    "//evil.com",
    "javascript:alert(1)",
    "https://cloud-auth.tomzlab.cn%2f%2fevil.com",
    `${AUTH_ORIGIN}/v1/oauth/authorize/extra`,
    `${AUTH_ORIGIN}/v1/oauth/token`,
    authorizeRedirect({ state, challenge, extra: { return_to: "https://evil.example/" } }),
    authorizeRedirect({ state: "short", challenge }),
    authorizeRedirect({ state, challenge: "short" }),
  ];

  for (const location of rejected) {
    const gateway = createOwnerGateway({
      config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
      requestAgent: async () => ({ status: 302, data: Buffer.alloc(0), headers: { location } }),
    });
    const base = await gateway.start(0);
    try {
      const response = await fetch(`${base}/oauth/start`, { redirect: "manual" });
      assert.equal(response.status, 302, location);
      assert.equal(response.headers.get("location"), "/", location);
      assert.equal(response.headers.get("x-oauth-redirect-rejected"), "1", location);
    } finally {
      await gateway.stop();
    }
  }

  const allowed = authorizeRedirect({ state, challenge });
  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    requestAgent: async () => ({ status: 302, data: Buffer.alloc(0), headers: { location: allowed } }),
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());
  const response = await fetch(`${base}/oauth/start`, { redirect: "manual" });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), allowed);
  assert.equal(response.headers.get("x-oauth-redirect-rejected"), null);

  const encoded = await fetch(`${base}/oauth/callback?state=${state}&code=%2f%2fevil.com`, { redirect: "manual" });
  assert.equal(encoded.status, 404);
});

test("AGT-116 callback rejects extra redirect parameters without exchanging a code", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch({ token: tokenPayload(clock.now), session: sessionPayload(clock.now) });
  const { base } = await startApi(t, { auth, clock });

  const start = await fetch(`${base}/oauth/start`, { redirect: "manual" });
  const state = startUrl(start).searchParams.get("state");
  for (const extra of [
    "return_to=https%3A%2F%2Fevil.example%2F",
    "redirect=https%3A%2F%2Fevil.example%2F",
    "next=%2F%2Fevil.com",
    "url=javascript%3Aalert(1)",
  ]) {
    const response = await fetch(`${base}/oauth/callback?state=${state}&code=abc&${extra}`, { redirect: "manual" });
    assert.equal(response.status, 400, extra);
  }
  assert.equal(auth.calls.filter((call) => call.url.endsWith(MIRA_OAUTH_TOKEN_PATH)).length, 0);
});

test("AGT-116 login ignores a caller-provided session id and issues a fresh one", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch({ token: tokenPayload(clock.now), session: sessionPayload(clock.now) });
  const agent = await startApi(t, { auth, clock });
  let callbackCookie;

  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    authorize: async () => ({ status: 401 }),
    requestAgent: async ({ path, method, body, headers }) => {
      if (path.startsWith("/oauth/callback")) callbackCookie = headers.cookie;
      const response = await fetch(agent.base + path, {
        method,
        headers,
        body: body?.length ? body : undefined,
        redirect: "manual",
      });
      const data = Buffer.from(await response.arrayBuffer());
      const out = {};
      for (const [key, value] of response.headers) {
        if (key !== "set-cookie") out[key] = value;
      }
      const setCookie = response.headers.getSetCookie?.() ?? [];
      if (setCookie.length > 0) out["set-cookie"] = setCookie;
      return { status: response.status, data, headers: out };
    },
  });
  const gatewayBase = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const start = await fetch(`${gatewayBase}/oauth/start`, { redirect: "manual" });
  const state = startUrl(start).searchParams.get("state");
  const attackerId = "A".repeat(43);
  const login = await fetch(`${gatewayBase}/oauth/callback?state=${state}&code=abc`, {
    redirect: "manual",
    headers: { cookie: `${OAUTH_SESSION_COOKIE}=${attackerId}` },
  });
  assert.equal(login.status, 302);
  assert.equal(callbackCookie, undefined);
  const cookie = cookieFrom(login);
  assert.ok(cookie.sessionId);
  assert.notEqual(cookie.sessionId, attackerId);

  const session = await fetch(`${gatewayBase}/oauth/session`, {
    headers: { cookie: `${OAUTH_SESSION_COOKIE}=${cookie.sessionId}` },
  });
  assert.equal(session.status, 200);
  const attacker = await fetch(`${gatewayBase}/oauth/session`, {
    headers: { cookie: `${OAUTH_SESSION_COOKIE}=${attackerId}` },
  });
  assert.equal(attacker.status, 401);
});

test("AGT-116 gateway forwards only a well-formed application session cookie", async (t) => {
  const gateway = createOwnerGateway({
    config: loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" }),
    requestAgent: async () => ({
      status: 302,
      data: Buffer.alloc(0),
      headers: {
        location: "/",
        "set-cookie": [
          "cloud_pi_session=attacker; Path=/; HttpOnly",
          "cloud_pi_session=BAD; Domain=evil.example; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=60",
        ],
      },
    }),
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const response = await fetch(`${base}/oauth/callback?state=${"S".repeat(43)}&code=abc`, { redirect: "manual" });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/");
  assert.equal(response.headers.get("set-cookie"), null);
});

test("AGT-116 logout only removes a well-formed server session id", async (t) => {
  const clock = createClock("2026-12-11T04:00:00Z");
  const auth = createAuthFetch();
  const { base, oauthDir } = await startApi(t, { auth, clock });
  await mkdir(oauthDir, { recursive: true, mode: 0o700 });
  const rogue = join(oauthDir, "session-ATTACK.json");
  await writeFile(rogue, "{}\n");

  const logout = await fetch(`${base}/oauth/logout`, {
    method: "POST",
    headers: { cookie: `${OAUTH_SESSION_COOKIE}=ATTACK`, origin: PUBLIC_ORIGIN },
  });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
  assert.equal(await readFile(rogue, "utf8"), "{}\n");
});
