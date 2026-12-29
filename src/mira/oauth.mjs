/**
 * Mira ID application OAuth V1 (AGT-116).
 *
 * Public client + authorization code + PKCE S256. The verifier, the one-time
 * state and the issued application session are kept server-side under the
 * instance state directory; only an opaque session id reaches the browser.
 *
 * Contract: uichat-mira/cloud-auth `docs/application-oauth-v1.md` and
 * `docs/open-platform-protocol-v1.md` §4. This is not OIDC and the `mas_v1`
 * application token is never a Cloud Session.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createKeyedQueue } from "../keyed-queue.mjs";
import { MCP_DEFAULTS } from "../mcp/config.mjs";
import { APPLICATION_FIXED, resolveApplicationStateDir } from "./application.mjs";

export const OAUTH_START_PATH = "/oauth/start";
export const OAUTH_CALLBACK_PATH = "/oauth/callback";
export const OAUTH_SESSION_PATH = "/oauth/session";
export const OAUTH_LOGOUT_PATH = "/oauth/logout";

export const OAUTH_PATHS = Object.freeze(new Set([
  OAUTH_START_PATH,
  OAUTH_CALLBACK_PATH,
  OAUTH_SESSION_PATH,
  OAUTH_LOGOUT_PATH,
]));

export const OAUTH_CALLBACK_QUERY_KEYS = Object.freeze(new Set([
  "code",
  "state",
  "error",
  "error_description",
]));

export const MIRA_OAUTH_CLIENT_ID = APPLICATION_FIXED.oauthClientId;
export const MIRA_OAUTH_CALLBACK_PATH = APPLICATION_FIXED.oauthCallbackPath;
export const MIRA_OAUTH_ISSUER = "mira:cloud-auth";
export const MIRA_OAUTH_AUTHORIZE_PATH = "/v1/oauth/authorize";
export const MIRA_OAUTH_TOKEN_PATH = "/v1/oauth/token";
export const MIRA_OAUTH_APPLICATION_SESSION_PATH = "/v1/oauth/application-session";
export const MIRA_OAUTH_LOGOUT_PATH = "/v1/oauth/application-session/logout";
export const DEFAULT_AUTH_PUBLIC_ORIGIN = "https://cloud-auth.tomzlab.cn";

export const OAUTH_SESSION_COOKIE = "cloud_pi_session";
/** Readable by same-origin JS for the double-submit CSRF check; never a credential. */
export const OAUTH_CSRF_COOKIE = "cloud_pi_csrf";
export const OAUTH_PENDING_TTL_MS = 10 * 60_000;
export const OAUTH_MAX_TOKEN_TTL_SECONDS = 3600;
/**
 * The local browser session slides on activity but can never exceed the Mira ID
 * application session that backs it. The token TTL is the effective absolute cap
 * (≤ {@link OAUTH_MAX_TOKEN_TTL_SECONDS}); the idle window below is what slides.
 */
export const OAUTH_SESSION_IDLE_TTL_MS = 30 * 60_000;
export const OAUTH_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const OAUTH_CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** Failure codes the browser login page can render; everything else stays opaque. */
export const OAUTH_LOGIN_ERROR_CODES = Object.freeze(new Set([
  "authorization_denied",
  "invalid_request",
  "invalid_token",
  "oauth_exchange_failed",
  "oauth_unavailable",
]));
export const OAUTH_CLEARED_SESSION_COOKIE =
  `${OAUTH_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
export const OAUTH_CLEARED_CSRF_COOKIE =
  `${OAUTH_CSRF_COOKIE}=; Path=/; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
const OAUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_PREFIX = "mas_v1.";
const MAX_CODE_LENGTH = 4096;
const MAX_QUERY_VALUE_LENGTH = 4096;

const present = (value) => (typeof value === "string" ? value.trim() : "");

function exactHttpsOrigin(value, field) {
  const raw = present(value);
  if (!raw) throw new Error(`${field} is required`);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${field} must be an exact HTTPS origin`);
  }
  if (url.protocol !== "https:" || url.origin !== raw || url.username || url.password) {
    throw new Error(`${field} must be an exact HTTPS origin`);
  }
  return raw;
}

export function resolveOAuthStateDir({ stateDir, env = process.env } = {}) {
  return join(resolveApplicationStateDir({ stateDir, env }), "oauth");
}

function randomValue(random, size = 32) {
  return Buffer.from(random(size)).toString("base64url");
}

function codeChallenge(verifier) {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

async function ensureDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function writeJsonFile(file, value) {
  const directory = dirname(file);
  const temporary = join(directory, `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
    await handle.close();
    handle = undefined;
    await chmod(temporary, 0o600);
    await rename(temporary, file);
    await chmod(file, 0o600);
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function jsonResult(status, body, headers = {}) {
  return {
    status,
    body,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  };
}

function methodNotAllowed(allow) {
  return jsonResult(405, { error: "method_not_allowed" }, { allow });
}

function redirectResult(location, headers = {}) {
  return { status: 302, empty: true, headers: { location, "cache-control": "no-store", ...headers } };
}

function sessionCookie(sessionId, maxAgeSeconds) {
  return `${OAUTH_SESSION_COOKIE}=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function csrfCookie(token, maxAgeSeconds) {
  return `${OAUTH_CSRF_COOKIE}=${token}; Path=/; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function clearedSessionCookie() {
  return OAUTH_CLEARED_SESSION_COOKIE;
}

function clearedCsrfCookie() {
  return OAUTH_CLEARED_CSRF_COOKIE;
}

export function readCookie(header, name) {
  const raw = Array.isArray(header) ? header.join(";") : header;
  if (typeof raw !== "string") return null;
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return part.slice(separator + 1).trim();
  }
  return null;
}

function validQueryValue(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_QUERY_VALUE_LENGTH;
}

function wantsHtml(accept) {
  return typeof accept === "string" && /(?:^|,)\s*text\/html\b/i.test(accept);
}

function tokenError() {
  return jsonResult(400, { error: "invalid_token" });
}

function exchangeError() {
  return jsonResult(502, { error: "oauth_exchange_failed" });
}

/**
 * Build the OAuth client service.
 *
 * `fetchImpl` is the only network seam; production uses the trusted Mira ID
 * HTTPS origin. `random` is the only entropy seam. Neither token contents nor
 * verifier/state values are ever logged or returned to the browser.
 */
export function createMiraOAuthService({
  appId,
  publicOrigin = MCP_DEFAULTS.publicOrigin,
  authOrigin = DEFAULT_AUTH_PUBLIC_ORIGIN,
  stateDir,
  env = process.env,
  now = () => Date.now(),
  fetchImpl = fetch,
  random = randomBytes,
  logger = {},
} = {}) {
  if (typeof appId !== "string" || appId.length === 0) throw new TypeError("appId is required");
  const origin = exactHttpsOrigin(publicOrigin, "publicOrigin");
  const authBase = exactHttpsOrigin(authOrigin, "authOrigin");
  const redirectUri = `${origin}${MIRA_OAUTH_CALLBACK_PATH}`;
  const directory = resolveOAuthStateDir({ stateDir, env });
  const clientId = MIRA_OAUTH_CLIENT_ID;
  const nowMs = () => {
    const value = typeof now === "function" ? now() : now;
    return value instanceof Date ? value.getTime() : Number(value);
  };

  const pendingFile = (state) => join(directory, `pending-${state}.json`);
  const sessionFile = (sessionId) => join(directory, `session-${sessionId}.json`);
  // Serialize only the local read/modify/write. Mira ID latency must not
  // delay logout, and a concurrent activity update must not recreate a file.
  const { run: withSessionLock } = createKeyedQueue();

  async function pruneExpired(clock) {
    let entries;
    try {
      entries = await readdir(directory);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const file = join(directory, name);
      if (name.startsWith("session-")) {
        // Failure to prune one file must not block login for another account.
        await withSessionLock(file, () => readSessionFile(file)).catch(() => {
          logger.warn?.("oauth: session cleanup unavailable");
        });
        continue;
      }
      if (!name.startsWith("pending-")) continue;
      try {
        const pending = JSON.parse(await readFile(file, "utf8"));
        if (!Number.isFinite(pending?.createdAt) || clock - pending.createdAt > OAUTH_PENDING_TTL_MS) {
          await rm(file, { force: true });
        }
      } catch {
        await rm(file, { force: true }).catch(() => {});
      }
    }
  }

  async function consumePending(state) {
    const consumed = join(directory, `consumed-${state}-${randomValue(random, 6)}.json`);
    try {
      await rename(pendingFile(state), consumed);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    try {
      return JSON.parse(await readFile(consumed, "utf8"));
    } catch {
      return null;
    } finally {
      await rm(consumed, { force: true }).catch(() => {});
    }
  }

  function sessionIdleExpired(session, clock) {
    const lastSeenAt = Number.isFinite(session?.lastSeenAt)
      ? session.lastSeenAt
      : Number.isFinite(session?.createdAt)
        ? session.createdAt
        : clock;
    // Sliding inactivity window; the token expiry remains the hard cap.
    return clock - lastSeenAt > OAUTH_SESSION_IDLE_TTL_MS;
  }

  /**
   * Read a local browser session. `touch` records activity, which slides the
   * inactivity window without ever extending past the Mira ID token expiry.
   * `allowIdle` lets logout still revoke a token whose local idle window lapsed.
   */
  async function readSessionFile(file, { touch = false, allowIdle = false, expiresBy = Infinity } = {}) {
    let session;
    try {
      session = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      if (!(error instanceof SyntaxError)) throw error;
    }
    const clock = nowMs();
    const expiresAtMs = Math.min(Date.parse(session?.expiresAt), expiresBy);
    if (typeof session?.accessToken !== "string" || !Number.isFinite(expiresAtMs) ||
        expiresAtMs <= clock || (!allowIdle && sessionIdleExpired(session, clock))) {
      await rm(file, { force: true }).catch(() => {});
      return null;
    }
    if (touch) {
      const next = { ...session, lastSeenAt: clock, expiresAt: new Date(expiresAtMs).toISOString() };
      await writeJsonFile(file, next);
      return next;
    }
    return session;
  }

  function readSession(sessionId, options) {
    if (!OAUTH_SESSION_ID_PATTERN.test(sessionId ?? "")) return null;
    const file = sessionFile(sessionId);
    return withSessionLock(file, () => readSessionFile(file, options));
  }

  async function exchangeCode(pending, code) {
    const body = new URLSearchParams();
    body.set("grant_type", "authorization_code");
    body.set("client_id", clientId);
    body.set("redirect_uri", pending.redirectUri);
    body.set("code", code);
    body.set("code_verifier", pending.verifier);

    let response;
    try {
      response = await fetchImpl(`${authBase}${MIRA_OAUTH_TOKEN_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      return { ok: false, failure: "exchange" };
    }
    if (response.status < 200 || response.status >= 300) return { ok: false, failure: "exchange" };
    let payload;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, failure: "token" };
    }
    const clock = nowMs();
    if (!payload || typeof payload !== "object") return { ok: false, failure: "token" };
    if (payload.token_type !== "Bearer") return { ok: false, failure: "token" };
    if (payload.issuer !== MIRA_OAUTH_ISSUER) return { ok: false, failure: "token" };
    if (payload.audience !== clientId) return { ok: false, failure: "token" };
    if (payload.appId !== appId) return { ok: false, failure: "token" };
    if (typeof payload.subject !== "string" || payload.subject.length === 0 || payload.subject.length > 256) {
      return { ok: false, failure: "token" };
    }
    if (typeof payload.access_token !== "string" ||
        !payload.access_token.startsWith(TOKEN_PREFIX) ||
        payload.access_token.length > 4096) {
      return { ok: false, failure: "token" };
    }
    if (!Number.isInteger(payload.expires_in) ||
        payload.expires_in < 1 ||
        payload.expires_in > OAUTH_MAX_TOKEN_TTL_SECONDS) {
      return { ok: false, failure: "token" };
    }
    const expiresAtMs = Date.parse(payload.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= clock) return { ok: false, failure: "token" };
    const effectiveMs = Math.min(expiresAtMs, clock + payload.expires_in * 1000);
    if (effectiveMs <= clock) return { ok: false, failure: "token" };

    const session = {
      subject: payload.subject,
      appId: payload.appId,
      issuer: payload.issuer,
      audience: payload.audience,
      expiresAt: new Date(effectiveMs).toISOString(),
      accessToken: payload.access_token,
    };
    const confirmed = await confirmApplicationSession(session);
    if (!confirmed.ok) return confirmed;
    session.expiresAt = new Date(confirmed.expiresAtMs).toISOString();
    return { ok: true, session };
  }

  async function confirmApplicationSession(session) {
    let response;
    try {
      response = await fetchImpl(`${authBase}${MIRA_OAUTH_APPLICATION_SESSION_PATH}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return { ok: false, failure: "unavailable" };
    }
    if (response.status === 401 || response.status === 403) return { ok: false, failure: "token" };
    if (response.status !== 200) return { ok: false, failure: "unavailable" };
    let payload;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, failure: "unavailable" };
    }
    const clock = nowMs();
    const expiresAtMs = Math.min(Date.parse(payload?.expiresAt), Date.parse(session.expiresAt));
    if (!payload ||
        payload.issuer !== MIRA_OAUTH_ISSUER ||
        payload.audience !== clientId ||
        payload.appId !== appId ||
        payload.subject !== session.subject ||
        !Number.isFinite(expiresAtMs) ||
        expiresAtMs <= clock) {
      return { ok: false, failure: "token" };
    }
    return { ok: true, expiresAtMs };
  }

  async function revokeRemote(session) {
    try {
      const response = await fetchImpl(`${authBase}${MIRA_OAUTH_LOGOUT_PATH}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (response.status === 204) return true;
      await response.body?.cancel();
      return false;
    } catch {
      // Best effort: local logout must still succeed when Mira ID is offline.
      return false;
    }
  }

  async function handleStart() {
    const clock = nowMs();
    await pruneExpired(clock);
    const state = randomValue(random);
    const verifier = randomValue(random);
    const pending = {
      state,
      verifier,
      redirectUri,
      createdAt: clock,
    };
    await writeJsonFile(pendingFile(state), pending);

    const authorize = new URL(`${authBase}${MIRA_OAUTH_AUTHORIZE_PATH}`);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("client_id", clientId);
    authorize.searchParams.set("redirect_uri", redirectUri);
    authorize.searchParams.set("state", state);
    authorize.searchParams.set("code_challenge", codeChallenge(verifier));
    authorize.searchParams.set("code_challenge_method", "S256");
    return redirectResult(authorize.href);
  }

  async function handleCallback(query) {
    for (const key of Object.keys(query ?? {})) {
      if (!OAUTH_CALLBACK_QUERY_KEYS.has(key)) return jsonResult(400, { error: "invalid_request" });
    }
    const state = query?.state;
    const code = query?.code;
    if (!validQueryValue(state) || !OAUTH_STATE_PATTERN.test(state)) {
      return jsonResult(400, { error: "invalid_request" });
    }
    const pending = await consumePending(state);
    if (!pending) return jsonResult(400, { error: "invalid_request" });
    if (pending.state !== state ||
        pending.redirectUri !== redirectUri ||
        typeof pending.verifier !== "string" ||
        pending.verifier.length < 43 ||
        pending.verifier.length > 128 ||
        !Number.isFinite(pending.createdAt) ||
        nowMs() - pending.createdAt > OAUTH_PENDING_TTL_MS) {
      return jsonResult(400, { error: "invalid_request" });
    }
    if (query?.error) return jsonResult(400, { error: "authorization_denied" });
    if (!validQueryValue(code) || code.length > MAX_CODE_LENGTH) {
      return jsonResult(400, { error: "invalid_request" });
    }

    const exchanged = await exchangeCode(pending, code);
    if (!exchanged.ok) {
      if (exchanged.failure === "exchange") return exchangeError();
      if (exchanged.failure === "unavailable") return jsonResult(503, { error: "oauth_unavailable" });
      return tokenError();
    }

    const clock = nowMs();
    const expiresAtMs = Date.parse(exchanged.session.expiresAt);
    const remainingSeconds = Math.floor((expiresAtMs - clock) / 1000);
    if (remainingSeconds < 1) return tokenError();

    const sessionId = randomValue(random);
    const csrfToken = randomValue(random);
    await writeJsonFile(sessionFile(sessionId), {
      ...exchanged.session,
      sessionId,
      csrfToken,
      createdAt: clock,
      lastSeenAt: clock,
    });
    logger.info?.("oauth: login established");
    return redirectResult("/", {
      "set-cookie": [
        sessionCookie(sessionId, remainingSeconds),
        csrfCookie(csrfToken, remainingSeconds),
      ],
    });
  }

  function clearedCookies() {
    return [clearedSessionCookie(), clearedCsrfCookie()];
  }

  function sessionRequired(clear) {
    return jsonResult(
      401,
      { error: "authentication_required" },
      clear ? { "set-cookie": clearedCookies() } : {},
    );
  }

  async function handleSession(headers) {
    const sessionId = readCookie(headers?.cookie, OAUTH_SESSION_COOKIE);
    const current = await readSession(sessionId);
    if (!current) return sessionRequired(Boolean(sessionId));
    const confirmed = await confirmApplicationSession(current);
    if (!confirmed.ok) {
      if (confirmed.failure === "unavailable") return jsonResult(503, { error: "oauth_unavailable" });
      const file = sessionFile(sessionId);
      await withSessionLock(file, () => rm(file, { force: true }));
      return sessionRequired(true);
    }
    // A logout or earlier expiry may have won while the confirmation was in flight.
    const session = await readSession(sessionId, { touch: true, expiresBy: confirmed.expiresAtMs });
    if (!session) return sessionRequired(false);
    const remainingSeconds = Math.floor((Date.parse(session.expiresAt) - nowMs()) / 1000);
    if (remainingSeconds < 1) return sessionRequired(true);
    const cookies = [sessionCookie(sessionId, remainingSeconds)];
    if (typeof session.csrfToken === "string" && OAUTH_CSRF_TOKEN_PATTERN.test(session.csrfToken)) {
      cookies.push(csrfCookie(session.csrfToken, remainingSeconds));
    }
    return jsonResult(
      200,
      {
        subject: session.subject,
        appId: session.appId,
        expiresAt: session.expiresAt,
      },
      // Sliding renewal: the absolute cap is still the Mira ID token expiry.
      { "set-cookie": cookies },
    );
  }

  async function handleLogout(headers) {
    const sessionId = readCookie(headers?.cookie, OAUTH_SESSION_COOKIE);
    const responseHeaders = { "set-cookie": clearedCookies(), "cache-control": "no-store" };
    // A cookie value is caller-controlled; only a well-formed session id may
    // name a file under the OAuth state directory.
    if (sessionId && OAUTH_SESSION_ID_PATTERN.test(sessionId)) {
      const file = sessionFile(sessionId);
      let session;
      try {
        session = await withSessionLock(file, async () => {
          const current = await readSessionFile(file, { allowIdle: true });
          await rm(file, { force: true });
          return current;
        });
      } catch {
        // Preserve the cookie so a retry can still identify the local session.
        return jsonResult(503, { error: "oauth_unavailable" }, { "cache-control": "no-store" });
      }
      if (session && !(await revokeRemote(session))) {
        return jsonResult(200, { remoteRevoked: false }, responseHeaders);
      }
    }
    logger.info?.("oauth: logout");
    return { status: 204, empty: true, headers: responseHeaders };
  }

  /**
   * Resolve the same-origin browser session for a business API request. Only a
   * server-side session id is trusted; the subject captured at login is the sole
   * account source. Remote re-confirmation is deliberately not on this hot path
   * (see the logout/expiry contract) — the local session is invalidated by its
   * idle window or by the Mira ID token expiry.
   */
  async function resolveBrowserSession(headers) {
    const sessionId = readCookie(headers?.cookie, OAUTH_SESSION_COOKIE);
    if (!sessionId) return { ok: false };
    const session = await readSession(sessionId, { touch: true });
    if (!session) return { ok: false };
    return { ok: true, accountId: session.subject, sessionId, expiresAt: session.expiresAt };
  }

  async function handleHttp({ method, pathname, query = {}, headers = {} } = {}) {
    const upper = String(method ?? "").toUpperCase();
    try {
      await ensureDirectory(directory);
    } catch {
      return jsonResult(503, { error: "oauth_unavailable" });
    }
    if (pathname === OAUTH_START_PATH) {
      if (upper !== "GET") return methodNotAllowed("GET");
      return await handleStart();
    }
    if (pathname === OAUTH_CALLBACK_PATH) {
      if (upper !== "GET") return methodNotAllowed("GET");
      const result = await handleCallback(query);
      // A browser navigation that fails lands back on the login page with a
      // stable reason code. Non-browser callers keep the JSON error contract.
      if (result.status >= 400 && wantsHtml(headers?.accept)) {
        const code = typeof result.body?.error === "string" ? result.body.error : "login_failed";
        const safe = OAUTH_LOGIN_ERROR_CODES.has(code) ? code : "login_failed";
        return redirectResult(`/?login_error=${safe}`);
      }
      return result;
    }
    if (pathname === OAUTH_SESSION_PATH) {
      if (upper !== "GET") return methodNotAllowed("GET");
      try {
        return await handleSession(headers);
      } catch {
        return jsonResult(503, { error: "oauth_unavailable" });
      }
    }
    if (pathname === OAUTH_LOGOUT_PATH) {
      if (upper !== "POST") return methodNotAllowed("POST");
      return await handleLogout(headers);
    }
    return jsonResult(404, { error: "not_found" });
  }

  return {
    handleHttp,
    resolveBrowserSession,
    directory,
    redirectUri,
    clientId,
    appId,
  };
}
