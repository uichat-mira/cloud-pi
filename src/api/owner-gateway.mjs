/**
 * Authenticated portal bridge in front of the loopback management API.
 *
 * Ask routes (`/v1/ask*`) are open to any active Cloud Auth session and are
 * streamed through frame by frame. Every other management route stays
 * owner-only. The unauthenticated AGT-034 API itself never leaves loopback.
 */
import { createHash } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import {
  APPLICATION_CLIENT_IP_HEADER,
  APPLICATION_LIMITS,
  MIRA_APPLICATION_MANIFEST_PATH,
  MIRA_REGISTRATION_VERIFY_PATH,
} from "../mira/application.mjs";
import {
  MIRA_OAUTH_AUTHORIZE_PATH,
  MIRA_OAUTH_CALLBACK_PATH,
  MIRA_OAUTH_CLIENT_ID,
  OAUTH_CALLBACK_PATH,
  OAUTH_CALLBACK_QUERY_KEYS,
  OAUTH_CLEARED_CSRF_COOKIE,
  OAUTH_CLEARED_SESSION_COOKIE,
  OAUTH_CSRF_COOKIE,
  OAUTH_LOGIN_ERROR_CODES,
  OAUTH_LOGOUT_PATH,
  OAUTH_SESSION_COOKIE,
  OAUTH_SESSION_PATH,
  OAUTH_START_PATH,
  readCookie,
} from "../mira/oauth.mjs";
import { ATTACHMENT_LIMITS } from "../conversation/attachments.mjs";
import { ASK_LIMITS } from "./ask-service.mjs";
import { createWindowRateLimiter } from "./rate-limit.mjs";
import { createWebStaticService } from "./web-static.mjs";
import { WEB_CONTENT_SECURITY_POLICY } from "./web-policy.mjs";

export { WEB_CONTENT_SECURITY_POLICY };

const SESSION = /^Bearer mcs_v1\.[A-Za-z0-9._-]{12,1024}$/;
const ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const MODEL_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,200}$/;
// Frozen Ask run id (`docs/architecture/ask-sse-v1.md` §5); also the guard
// that keeps `..` and separators from reaching the loopback API.
const ASK_RUN_ID = /^r-\d{8}T\d{6}-[a-z0-9]{6}$/;
const CONVERSATION_ID = /^c-\d{8}T\d{6}-[a-z0-9]{6}$/;
const ATTACHMENT_ID = /^att-\d{8}T\d{6}-[a-z0-9]{6}$/;
const MEMORY_ID = /^m-\d{8}T\d{6}-[a-z0-9]{6}$/;
const INSTANCE_TICKET = /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_BODY = 16_384;
const ASK_MAX_BODY = ASK_LIMITS.maxPromptBytes + 8 * 1024;
const ATTACHMENT_MAX_BODY = ATTACHMENT_LIMITS.maxUploadBytes;
const AUTH_CACHE_TTL_MS = 45_000;
// SSE frames carry a 15s heartbeat upstream, so this only bounds a truly dead
// connection. It must not inherit the 10s control-route timeout.
const ASK_IDLE_TIMEOUT_MS = 10 * 60_000;
const ACCOUNT_HEADER = "x-cloud-account-id";

// The Mira node runs these services on fixed loopback ports. No configurable
// proxy destination is needed, which also removes an SSRF routing surface.
const AUTH_ORIGIN = "http://127.0.0.1:8788";
const AGENT_ORIGIN = "http://127.0.0.1:8787";
const DEFAULT_PUBLIC_ORIGIN = "https://pi.6260381.xyz";
const MCP_PATH = "/mcp";
const WEB_GET_PATHS = new Set(["/"]);
// API-shaped paths are never answered from the static build; they keep their
// existing gateway behavior (auth, OAuth, manifest/registration, MCP).
const STATIC_EXCLUDED_PREFIXES = Object.freeze(["/v1", "/oauth", "/mcp", "/.well-known", "/mira"]);
const PUBLIC_APPLICATION_GET_PATHS = new Set([MIRA_APPLICATION_MANIFEST_PATH]);
const PUBLIC_APPLICATION_POST_PATHS = new Set([MIRA_REGISTRATION_VERIFY_PATH]);
const OAUTH_GET_PATHS = new Set([OAUTH_START_PATH, OAUTH_CALLBACK_PATH, OAUTH_SESSION_PATH]);
const OAUTH_POST_PATHS = new Set([OAUTH_LOGOUT_PATH]);
const DEFAULT_PUBLIC_RATE_LIMIT = Object.freeze({ perIp: 120, global: 600, windowMs: 60_000 });
const DEFAULT_OAUTH_RATE_LIMIT = Object.freeze({ perIp: 60, global: 300, windowMs: 60_000 });
const RESOURCE_METADATA_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);
// The MCP endpoint authenticates its own bearer credential. The gateway only
// forwards transport fields and never makes an identity decision for it.
const MCP_FORWARD_HEADERS = Object.freeze([
  "authorization",
  "accept",
  "content-type",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
]);

export function loadOwnerGatewayConfig(env = process.env) {
  const ownerId = String(env.CLOUD_AGENT_OWNER_ACCOUNT_ID ?? "").trim();
  if (!/^[A-Za-z0-9._-]{3,128}$/.test(ownerId)) throw new Error("CLOUD_AGENT_OWNER_ACCOUNT_ID required");
  const portalOrigin = String(env.CLOUD_AGENT_PORTAL_ORIGIN ?? "https://cloud-auth.tomzlab.cn");
  if (!portalOrigin.startsWith("https://") || new URL(portalOrigin).origin !== portalOrigin) {
    throw new Error("portal origin must be an exact HTTPS origin");
  }
  const port = Number(env.CLOUD_AGENT_OWNER_GATEWAY_PORT ?? 8793);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid owner port");
  const publicOrigin = String(env.CLOUD_AGENT_PUBLIC_ORIGIN || DEFAULT_PUBLIC_ORIGIN).trim();
  let publicUrl;
  try {
    publicUrl = new URL(publicOrigin);
  } catch {
    throw new Error("public origin must be an exact HTTPS origin");
  }
  if (publicUrl.protocol !== "https:" || publicUrl.origin !== publicOrigin) {
    throw new Error("public origin must be an exact HTTPS origin");
  }
  if ((env.CLOUD_AGENT_AUTH_ORIGIN && env.CLOUD_AGENT_AUTH_ORIGIN !== AUTH_ORIGIN) ||
      (env.CLOUD_AGENT_API_ORIGIN && env.CLOUD_AGENT_API_ORIGIN !== AGENT_ORIGIN)) {
    throw new Error("owner gateway peers must use fixed 127.0.0.1 service ports");
  }
  return { ownerId, portalOrigin, publicOrigin, port, authOrigin: AUTH_ORIGIN, agentOrigin: AGENT_ORIGIN };
}

/**
 * Canonicalize the public OAuth routes. `undefined` means "not an OAuth path";
 * `null` means an OAuth-shaped path with an unsupported method or bad query.
 * The callback keeps only the protocol fields and rejects duplicates.
 */
function oauthAuthorizedPath(method, u) {
  if (u.pathname === OAUTH_START_PATH || u.pathname === OAUTH_SESSION_PATH) {
    return method === "GET" && !u.search ? u.pathname : null;
  }
  if (u.pathname === OAUTH_LOGOUT_PATH) {
    return method === "POST" && !u.search ? u.pathname : null;
  }
  if (u.pathname === OAUTH_CALLBACK_PATH) {
    if (method !== "GET" || u.search.length > 8192) return null;
    const seen = new Set();
    const canonical = new URLSearchParams();
    for (const [key, value] of u.searchParams) {
      if (!OAUTH_CALLBACK_QUERY_KEYS.has(key) || seen.has(key) || value.length > 4096) return null;
      seen.add(key);
      canonical.append(key, value);
    }
    return canonical.size > 0 ? `${OAUTH_CALLBACK_PATH}?${canonical.toString()}` : OAUTH_CALLBACK_PATH;
  }
  return undefined;
}

const OAUTH_AUTHORIZE_QUERY_KEYS = new Set([
  "response_type",
  "client_id",
  "redirect_uri",
  "state",
  "code_challenge",
  "code_challenge_method",
]);
// PKCE state/verifier challenge values are 32 random bytes in base64url.
const OAUTH_PKCE_VALUE = /^[A-Za-z0-9_-]{43}$/;
const OAUTH_COOKIE_MAX_AGE = /^(?:0|[1-9][0-9]{0,3})$/;
const OAUTH_LOGIN_ERROR_REDIRECT = /^\/\?login_error=([a-z_]{3,40})$/;

/**
 * Allow only the exact redirect targets this gateway itself can produce:
 * the callback's canonical home/error page, and the fixed Mira ID authorize
 * endpoint carrying a complete, well-formed PKCE request. Everything else is
 * rejected; callers fall back to `/` instead of reflecting an arbitrary target.
 */
function safeOAuthLocation(raw, pathname, config) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096) return null;
  if (pathname === OAUTH_CALLBACK_PATH) {
    if (raw === "/") return "/";
    const errorMatch = OAUTH_LOGIN_ERROR_REDIRECT.exec(raw);
    if (errorMatch && OAUTH_LOGIN_ERROR_CODES.has(errorMatch[1])) return raw;
    return null;
  }
  if (pathname !== OAUTH_START_PATH) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.origin !== config.portalOrigin || url.pathname !== MIRA_OAUTH_AUTHORIZE_PATH) return null;
  const seen = new Set();
  for (const [key] of url.searchParams) {
    if (!OAUTH_AUTHORIZE_QUERY_KEYS.has(key) || seen.has(key)) return null;
    seen.add(key);
  }
  const expectedRedirect = `${config.publicOrigin}${MIRA_OAUTH_CALLBACK_PATH}`;
  if (url.searchParams.get("response_type") !== "code") return null;
  if (url.searchParams.get("client_id") !== MIRA_OAUTH_CLIENT_ID) return null;
  if (url.searchParams.get("redirect_uri") !== expectedRedirect) return null;
  if (url.searchParams.get("code_challenge_method") !== "S256") return null;
  const state = url.searchParams.get("state");
  const challenge = url.searchParams.get("code_challenge");
  if (!OAUTH_PKCE_VALUE.test(state ?? "") || !OAUTH_PKCE_VALUE.test(challenge ?? "")) return null;
  // Rebuild from the fixed origin and regex-validated values so no other
  // upstream-supplied component can survive into the Location header.
  const authorize = new URL(`${config.portalOrigin}${MIRA_OAUTH_AUTHORIZE_PATH}`);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", MIRA_OAUTH_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", expectedRedirect);
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  return authorize.href;
}

/**
 * Rebuild session/CSRF cookies from a strict shape check. Their values are
 * always server-generated upstream; the gateway only accepts a 43-character
 * base64url value and never forwards an arbitrary `Set-Cookie` header. An
 * inbound client cookie is never echoed here, which also blocks session
 * fixation at the public boundary.
 */
function safeOAuthCookie(value) {
  if (typeof value !== "string") return null;
  if (value === OAUTH_CLEARED_SESSION_COOKIE) return OAUTH_CLEARED_SESSION_COOKIE;
  if (value === OAUTH_CLEARED_CSRF_COOKIE) return OAUTH_CLEARED_CSRF_COOKIE;
  const sessionPrefix = `${OAUTH_SESSION_COOKIE}=`;
  if (value.startsWith(sessionPrefix)) {
    const match = /^([A-Za-z0-9_-]{43}); Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=([0-9]+)$/
      .exec(value.slice(sessionPrefix.length));
    if (!match) return null;
    const seconds = Number(match[2]);
    if (!OAUTH_COOKIE_MAX_AGE.test(match[2]) || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
      return null;
    }
    return `${OAUTH_SESSION_COOKIE}=${match[1]}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
  }
  const csrfPrefix = `${OAUTH_CSRF_COOKIE}=`;
  if (value.startsWith(csrfPrefix)) {
    const match = /^([A-Za-z0-9_-]{43}); Path=\/; Secure; SameSite=Lax; Max-Age=([0-9]+)$/
      .exec(value.slice(csrfPrefix.length));
    if (!match) return null;
    const seconds = Number(match[2]);
    if (!OAUTH_COOKIE_MAX_AGE.test(match[2]) || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
      return null;
    }
    return `${OAUTH_CSRF_COOKIE}=${match[1]}; Path=/; Secure; SameSite=Lax; Max-Age=${seconds}`;
  }
  return null;
}

function safeOAuthCookies(raw) {
  const values = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  return values.map(safeOAuthCookie).filter((cookie) => cookie !== null);
}

// Emit an explicit canonical path, not raw req.url. Only known route shapes,
// bounded identifiers and listed query keys can reach the loopback API.
function authorizedPath(method, raw) {
  if (/%2f|%5c|%2e|%25/i.test(raw)) return null;
  const u = new URL(raw, "http://127.0.0.1");
  if (u.pathname === "/") {
    if (method !== "GET") return null;
    const params = u.searchParams;
    if ([...params.keys()].some((key) => key !== "login_error")) return null;
    if (!params.has("login_error")) return "/";
    const code = params.get("login_error");
    if (!OAUTH_LOGIN_ERROR_CODES.has(code)) return null;
    return `/?login_error=${code}`;
  }
  if (PUBLIC_APPLICATION_GET_PATHS.has(u.pathname)) {
    return method === "GET" && !u.search ? u.pathname : null;
  }
  if (PUBLIC_APPLICATION_POST_PATHS.has(u.pathname)) {
    return method === "POST" && !u.search ? u.pathname : null;
  }
  const oauth = oauthAuthorizedPath(method, u);
  if (oauth !== undefined) return oauth;
  if (u.pathname === MCP_PATH || u.pathname === `${MCP_PATH}/`) {
    return ["GET", "POST"].includes(method) && !u.search ? MCP_PATH : null;
  }
  if (RESOURCE_METADATA_PATHS.has(u.pathname)) {
    return method === "GET" && !u.search ? u.pathname : null;
  }
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts[0] !== "v1") return null;
  if (parts[1] === "models") {
    if (parts.length === 2) {
      if (method === "GET") {
        const params = u.searchParams;
        if ([...params.keys()].some((key) => key !== "includeDisabled")) return null;
        if (params.has("includeDisabled") && !["1", "true"].includes(params.get("includeDisabled"))) {
          return null;
        }
        return "/v1/models" + (params.has("includeDisabled") ? "?includeDisabled=1" : "");
      }
      if (method === "POST" && !u.search) return "/v1/models";
      return null;
    }
    if (parts.length === 3 && parts[2] === "discover" && method === "POST" && !u.search) {
      return "/v1/models/discover";
    }
    if (parts.length === 3 && MODEL_ID.test(parts[2]) && !u.search) {
      if (method === "PATCH" || method === "DELETE") return "/v1/models/" + parts[2];
    }
    return null;
  }
  if (["health", "status"].includes(parts[1]) && method === "GET" && parts.length === 2 && !u.search) {
    return "/v1/" + parts[1];
  }
  if (parts[1] === "schedules") {
    if (parts.length === 2 && ["GET", "POST"].includes(method) && !u.search) return "/v1/schedules";
    if (!ID.test(parts[2])) return null;
    const base = "/v1/schedules/" + parts[2];
    if (parts.length === 3 && ["GET", "PATCH", "DELETE"].includes(method) && !u.search) return base;
    if (parts.length === 4 && method === "POST" && ["pause", "enable", "run-now", "cancel"].includes(parts[3]) && !u.search) return base + "/" + parts[3];
    return null;
  }
  if (parts[1] === "ask") {
    if (parts.length === 2 && method === "POST" && !u.search) return "/v1/ask";
    if (!ASK_RUN_ID.test(parts[2] ?? "")) return null;
    const base = "/v1/ask/" + parts[2];
    if (parts.length === 3 && method === "GET" && !u.search) return base;
    if (parts.length === 4 && !u.search) {
      if (parts[3] === "events" && ["GET", "POST"].includes(method)) return base + "/events";
      if (parts[3] === "cancel" && method === "POST") return base + "/cancel";
    }
    return null;
  }
  if (parts[1] === "conversations") {
    if (parts.length === 2) {
      if (method === "POST" && !u.search) return "/v1/conversations";
      if (method !== "GET") return null;
      const params = u.searchParams;
      if ([...params.keys()].some((key) => !["limit", "cursor"].includes(key))) return null;
      const qs = new URLSearchParams();
      if (params.has("limit") && /^(?:[1-9]|[1-4][0-9]|50)$/.test(params.get("limit"))) {
        qs.set("limit", params.get("limit"));
      } else if (params.has("limit")) {
        return null;
      }
      if (params.has("cursor")) {
        if (!/^[A-Za-z0-9_-]{1,1024}$/.test(params.get("cursor"))) return null;
        qs.set("cursor", params.get("cursor"));
      }
      return "/v1/conversations" + (qs.size ? `?${qs.toString()}` : "");
    }
    if (!CONVERSATION_ID.test(parts[2] ?? "")) return null;
    const base = "/v1/conversations/" + parts[2];
    if (parts.length === 3) {
      if (method === "GET" && !u.search) return base;
      if (method === "PATCH" && !u.search) return base;
      if (method === "DELETE") {
        const params = u.searchParams;
        if ([...params.keys()].some((key) => key !== "cascade")) return null;
        if (params.has("cascade") && params.get("cascade") !== "memory") return null;
        return base + (params.has("cascade") ? "?cascade=memory" : "");
      }
      return null;
    }
    if (parts.length === 4 && parts[3] === "attachments") {
      if (method === "POST" && !u.search) return base + "/attachments";
      return null;
    }
    if (
      parts.length === 6 &&
      parts[3] === "attachments" &&
      parts[5] === "content" &&
      method === "GET" &&
      !u.search &&
      ATTACHMENT_ID.test(parts[4] ?? "")
    ) {
      return base + "/attachments/" + parts[4] + "/content";
    }
    if (parts.length === 4 && parts[3] === "messages") {
      if (method === "POST" && !u.search) return base + "/messages";
      if (method !== "GET") return null;
      const params = u.searchParams;
      if ([...params.keys()].some((key) => !["limit", "before"].includes(key))) return null;
      const qs = new URLSearchParams();
      if (params.has("limit") && /^(?:[1-9]|[1-9][0-9]|100)$/.test(params.get("limit"))) {
        qs.set("limit", params.get("limit"));
      } else if (params.has("limit")) {
        return null;
      }
      if (params.has("before") && !/^[1-9][0-9]{0,15}$/.test(params.get("before"))) return null;
      if (params.has("before")) qs.set("before", params.get("before"));
      return base + "/messages" + (qs.size ? `?${qs.toString()}` : "");
    }
    return null;
  }
  if (parts[1] === "memory") {
    if (parts.length === 2 && method === "GET") {
      const params = u.searchParams;
      if ([...params.keys()].some((key) => key !== "limit")) return null;
      if (params.has("limit") && !/^(?:[1-9]|[1-9][0-9]|1[0-9]{2}|200)$/.test(params.get("limit"))) return null;
      return "/v1/memory" + (params.has("limit") ? `?limit=${params.get("limit")}` : "");
    }
    if (parts.length === 3 && method === "DELETE" && !u.search && MEMORY_ID.test(parts[2])) {
      return "/v1/memory/" + parts[2];
    }
    return null;
  }
  if (parts[1] === "im") {
    if (parts.length === 3 && parts[2] === "bindings" && method === "GET" && !u.search) {
      return "/v1/im/bindings";
    }
    if (parts.length === 4 && parts[2] === "bindings" && parts[3] === "token" && method === "POST" && !u.search) {
      return "/v1/im/bindings/token";
    }
    if (parts.length === 4 && parts[2] === "bindings" && parts[3] === "qr" && method === "POST" && !u.search) {
      return "/v1/im/bindings/qr";
    }
    if (
      parts.length === 5 &&
      parts[2] === "bindings" &&
      parts[3] === "feishu" &&
      parts[4] === "qr" &&
      method === "POST" &&
      !u.search
    ) {
      return "/v1/im/bindings/feishu/qr";
    }
    if (
      parts.length === 6 &&
      parts[2] === "bindings" &&
      parts[3] === "feishu" &&
      parts[4] === "qr" &&
      method === "GET" &&
      !u.search &&
      /^[a-f0-9]{24,64}$/.test(parts[5] ?? "")
    ) {
      return "/v1/im/bindings/feishu/qr/" + parts[5];
    }
    if (
      parts.length === 5 &&
      parts[2] === "bindings" &&
      parts[3] === "qr" &&
      parts[4] === "poll" &&
      method === "POST" &&
      !u.search
    ) {
      return "/v1/im/bindings/qr/poll";
    }
    if (parts.length === 4 && parts[2] === "bindings" && method === "DELETE" && !u.search && ID.test(parts[3])) {
      return "/v1/im/bindings/" + parts[3];
    }
    return null;
  }
  if (parts[1] === "runs" && method === "GET") {
    if (parts.length === 2) {
      const params = u.searchParams;
      if ([...params.keys()].some(k => !["limit", "scheduleId"].includes(k))) return null;
      if (params.has("limit") && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(params.get("limit"))) return null;
      if (params.has("scheduleId") && !ID.test(params.get("scheduleId"))) return null;
      const qs = new URLSearchParams();
      if (params.has("limit")) qs.set("limit", params.get("limit"));
      if (params.has("scheduleId")) qs.set("scheduleId", params.get("scheduleId"));
      return "/v1/runs" + (qs.size ? "?" + qs.toString() : "");
    }
    if (!ID.test(parts[2]) || u.search) return null;
    if (parts.length === 3) return "/v1/runs/" + parts[2];
    if (parts.length === 4 && ["report", "delivery"].includes(parts[3])) return "/v1/runs/" + parts[2] + "/" + parts[3];
  }
  return null;
}

function isAskPath(path) {
  return path === "/v1/ask" || path.startsWith("/v1/ask/");
}

function isStaticCandidate(pathname) {
  if (pathname === MIRA_REGISTRATION_VERIFY_PATH) return false;
  return !STATIC_EXCLUDED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

/**
 * Routes that may be used by the native instance-ticket client and the Web
 * browser-session client. Single-turn `POST /v1/ask` deliberately stays on the
 * existing Cloud-Session/owner path.
 */
function isDelegatedPath(path) {
  const clean = path.split("?")[0];
  if (clean === "/v1/models" || clean.startsWith("/v1/models/")) return true;
  if (clean.startsWith("/v1/conversations")) return true;
  if (clean === "/v1/memory" || clean.startsWith("/v1/memory/")) return true;
  if (clean === "/v1/im/bindings" || clean.startsWith("/v1/im/bindings/")) return true;
  // AGT-130: every account manages its own plans, so these are delegated routes
  // now; the gateway no longer applies the owner-only gate to them.
  if (clean === "/v1/schedules" || clean.startsWith("/v1/schedules/")) return true;
  if (clean.startsWith("/v1/ask/")) return true;
  return false;
}

function hasBrowserSession(headers) {
  return typeof readCookie(headers?.cookie, OAUTH_SESSION_COOKIE) === "string";
}

/**
 * Browser writes need an exact public Origin plus the double-submit CSRF token.
 * A legacy session without the readable cookie still gets the Origin check.
 */
function browserWriteAllowed(headers, config) {
  if (headers?.origin !== config.publicOrigin) return false;
  const cookieToken = readCookie(headers?.cookie, OAUTH_CSRF_COOKIE);
  if (!cookieToken) return true;
  const headerToken = headers?.["x-csrf-token"];
  return typeof headerToken === "string" && headerToken === cookieToken;
}

function clientAddress(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const first = typeof forwarded === "string" ? forwarded.split(",")[0]?.trim() : "";
  if (first && isIP(first)) return first;
  return req.socket?.remoteAddress || "unknown";
}

function respond(res, status, payload, headers = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    ...headers,
  });
  res.end(body);
}

/**
 * Build outbound headers from scratch. A network boundary, not a generic HTTP
 * proxy: the requested route was enumerated by `authorizedPath()`, and the
 * caller cannot choose scheme, host, port or redirect destination.
 */
function upstreamHeaders({ body, accountId, headers = {} }) {
  const out = { ...headers };
  if (body?.length) {
    if (!out["content-type"]) out["content-type"] = "application/json";
    out["content-length"] = body.length;
  }
  // The verified Cloud Auth account id is the only identity the loopback API
  // may trust. Incoming client headers are never copied, so a caller cannot
  // spoof this value.
  if (accountId) out[ACCOUNT_HEADER] = accountId;
  return out;
}

async function requestLocalAgent({ path, method, body, timeoutMs, accountId, headers }) {
  const port = 8787;
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ // NOSONAR ssrf: destination is the fixed loopback agent (127.0.0.1:8787); path is a canonical constant from authorizedPath(), never raw req.url
      hostname: "127.0.0.1",
      port,
      path,
      method,
      headers: upstreamHeaders({ body, accountId, headers }),
      agent: false,
      timeout: timeoutMs,
    }, (res) => {
      const parts = [];
      let length = 0;
      res.on("data", (chunk) => {
        length += chunk.length;
        if (length > 1_048_576) {
          req.destroy(Object.assign(new Error("local API response exceeds limit"), { status: 502 }));
          return;
        }
        parts.push(chunk);
      });
      res.on("end", () => resolve({
        status: res.statusCode || 502,
        data: Buffer.concat(parts),
        headers: res.headers,
      }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("local API timeout")));
    req.end(body?.length ? body : undefined);
  });
}

async function collectBody(req, maxBodyBytes = MAX_BODY) {
  if (Number(req.headers["content-length"]) > maxBodyBytes) return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The only response types the gateway forwards; anything else is opaque bytes. */
const FORWARDED_CONTENT_TYPES = new Set([
  "text/event-stream",
  "text/event-stream; charset=utf-8",
  "application/json",
  "application/json; charset=utf-8",
]);

function forwardedContentType(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return FORWARDED_CONTENT_TYPES.has(normalized) ? normalized : "application/octet-stream";
}

/**
 * Frame-by-frame proxy for Ask routes. Returns a function that pipes the
 * upstream response to the client as it arrives, never buffering it. The
 * returned function resolves once the upstream response ends.
 *
 * `hostname`/`port` are test seams only; the default always targets the fixed
 * numeric loopback API, and no caller input can change the destination.
 */
export function createStreamingAgentProxy({ hostname = "127.0.0.1", port = 8787 } = {}) {
  return function requestAgentStream({ path, method, body, timeoutMs, accountId, headers, res }) {
    return new Promise((resolve, reject) => {
      let upstreamResponse = null;
      let settled = false;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        res.removeListener("close", onClientClose);
        fn(value);
      };

      const upstream = httpRequest({ // NOSONAR ssrf: destination is the fixed loopback agent (127.0.0.1:8787); path is a canonical constant from authorizedPath(), never raw req.url
        hostname,
        port,
        path,
        method,
        headers: upstreamHeaders({ body, accountId, headers }),
        agent: false,
        timeout: timeoutMs,
      }, (up) => {
        upstreamResponse = up;
        const out = {
          "content-type": forwardedContentType(up.headers["content-type"]),
          "cache-control": "no-store",
          // Never buffer or compress a streamed response, regardless of what an
          // upstream (or a misconfigured proxy) advertises.
          "x-accel-buffering": "no",
          "x-content-type-options": "nosniff",
        };
        if (up.headers["x-request-id"]) out["x-request-id"] = up.headers["x-request-id"];
        if (up.headers["www-authenticate"]) out["www-authenticate"] = up.headers["www-authenticate"];
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          // No content-length: an event stream has no known size. The upstream
          // status (including 4xx) is forwarded unchanged, never rewritten.
          res.writeHead(up.statusCode || 502, out);
          res.flushHeaders?.();
        }
        up.on("data", (chunk) => {
          if (res.writableEnded || res.destroyed) return;
          // Streamed verbatim by design; the MIME type is whitelisted above.
          if (!res.write(chunk)) {
            up.pause();
            res.once("drain", () => up.resume());
          }
        });
        up.on("end", () => {
          if (!res.writableEnded && !res.destroyed) res.end(); // NOSONAR reflected-xss: fixed loopback upstream, whitelisted MIME, byte-for-byte proxy
          settle(resolve, { status: up.statusCode || 502 });
        });
        up.on("error", (error) => {
          if (!res.writableEnded && !res.destroyed) res.destroy();
          settle(reject, error);
        });
        up.on("aborted", () => {
          if (!res.writableEnded && !res.destroyed) res.destroy();
          settle(reject, new Error("local API stream aborted"));
        });
      });

      // A client that goes away must not leave the upstream connection pinned
      // until the 10 minute idle timer: drop it and settle the proxy promise.
      function onClientClose() {
        if (res.writableFinished) return;
        upstream.destroy();
        upstreamResponse?.destroy();
        settle(reject, Object.assign(new Error("client disconnected"), { clientClosed: true }));
      }
      res.once("close", onClientClose);

      upstream.on("error", (error) => settle(reject, error));
      upstream.on("timeout", () => upstream.destroy(Object.assign(new Error("local API idle timeout"), { status: 504 })));
      upstream.end(body?.length ? body : undefined);
    });
  };
}

/** Return the active Cloud Auth account, or a status-only rejection. */
export async function verifyCloudSession(bearer, config, fetchImpl = fetch) {
  try {
    const r = await fetchImpl(config.authOrigin + "/v1/auth/session", {
      method: "GET", headers: { authorization: bearer, accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(3000),
    });
    if (r.status === 401 || r.status === 403) return { status: 401 };
    if (r.status !== 200) return { status: 503 };
    const data = await r.json();
    const accountId = data?.account?.id;
    if (typeof accountId !== "string" || accountId.length === 0) return { status: 503 };
    return { status: 200, accountId };
  } catch { return { status: 503 }; }
}

export async function verifyCloudOwner(bearer, config, fetchImpl = fetch) {
  const result = await verifyCloudSession(bearer, config, fetchImpl);
  if (result.status !== 200) return result.status;
  return result.accountId === config.ownerId ? 200 : 403;
}

function normalizeAuthorization(value, config) {
  if (typeof value === "number") {
    return value === 200 ? { status: 200, accountId: config.ownerId } : { status: value };
  }
  if (value && Number.isInteger(value.status)) {
    if (value.status === 200) {
      if (typeof value.accountId !== "string" || value.accountId.length === 0) return { status: 503 };
      return { status: 200, accountId: value.accountId };
    }
    return { status: value.status };
  }
  return { status: 503 };
}

export function createOwnerGateway({
  config,
  fetchImpl = fetch,
  authorize,
  requestAgent = requestLocalAgent,
  requestAgentStream = createStreamingAgentProxy(),
  webRoot = null,
  now = () => Date.now(),
  publicRateLimit = DEFAULT_PUBLIC_RATE_LIMIT,
  oauthRateLimit = DEFAULT_OAUTH_RATE_LIMIT,
} = {}) {
  if (!config) throw new TypeError("config required");
  const webStatic = webRoot ? createWebStaticService({ root: webRoot }) : null;
  const authCache = new Map();
  const cacheKey = (bearer) => createHash("sha256").update(bearer).digest("hex");
  // The public application surface has its own admission budget, separate from
  // owner/ask authentication. Both per-caller and process-wide windows apply.
  const publicPerIp = createWindowRateLimiter({ limit: publicRateLimit.perIp, windowMs: publicRateLimit.windowMs, now });
  const publicGlobal = createWindowRateLimiter({ limit: publicRateLimit.global, windowMs: publicRateLimit.windowMs, now });
  // OAuth login traffic is user-facing and must not consume the application
  // discovery budget (or vice versa).
  const oauthPerIp = createWindowRateLimiter({ limit: oauthRateLimit.perIp, windowMs: oauthRateLimit.windowMs, now });
  const oauthGlobal = createWindowRateLimiter({ limit: oauthRateLimit.global, windowMs: oauthRateLimit.windowMs, now });

  async function authenticate(bearer) {
    // The injectable `authorize` is a test seam; production always verifies the
    // Cloud Auth session and caches successful results for 45s by token hash.
    if (authorize) return normalizeAuthorization(await authorize(bearer), config);
    const nowMs = now();
    const key = cacheKey(bearer);
    const cached = authCache.get(key);
    if (cached && nowMs - cached.at < AUTH_CACHE_TTL_MS) {
      return { status: 200, accountId: cached.accountId };
    }
    if (cached) authCache.delete(key);
    const result = await verifyCloudSession(bearer, config, fetchImpl);
    if (result.status === 200) {
      authCache.set(key, { accountId: result.accountId, at: nowMs });
      for (const [stale, entry] of authCache) {
        if (nowMs - entry.at >= AUTH_CACHE_TTL_MS) authCache.delete(stale);
      }
    }
    return result;
  }
  let server = null;
  async function handle(req, res) {
    try {
      const method = req.method ?? "";
      if (webStatic && (method === "GET" || method === "HEAD")) {
        let pathname = null;
        try {
          pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        } catch {
          pathname = null;
        }
        if (pathname !== null && isStaticCandidate(pathname)) {
          await webStatic.serve(req, res);
          return;
        }
      }
      const path = authorizedPath(method, req.url ?? "/");
      if (path === null) return respond(res, 404, { error: "not_found" });

      const oauthPath = path.split("?")[0];
      if (WEB_GET_PATHS.has(oauthPath)) {
        const clientIp = clientAddress(req);
        if (!publicPerIp.allow(clientIp) || !publicGlobal.allow("global")) {
          return respond(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        }
        const result = await requestAgent({ path, method: "GET", timeoutMs: 10_000 });
        const type = String(result.headers?.["content-type"] ?? "");
        const headers = {
          "content-type": type.startsWith("text/html")
            ? "text/html; charset=utf-8"
            : "application/octet-stream",
          "content-length": result.data.length,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          // Never reflect an upstream-provided policy, even if it looks valid.
          "content-security-policy": WEB_CONTENT_SECURITY_POLICY,
        };
        if (typeof result.headers?.["referrer-policy"] === "string") {
          headers["referrer-policy"] = result.headers["referrer-policy"];
        }
        res.writeHead(result.status, headers);
        res.end(result.data);
        return;
      }
      if (OAUTH_GET_PATHS.has(oauthPath) || OAUTH_POST_PATHS.has(oauthPath)) {
        const clientIp = clientAddress(req);
        if (!oauthPerIp.allow(clientIp) || !oauthGlobal.allow("global")) {
          return respond(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        }
        if (OAUTH_POST_PATHS.has(oauthPath)) {
          const origin = req.headers.origin;
          if (origin !== undefined && origin !== config.publicOrigin) {
            return respond(res, 403, { error: "origin_not_allowed" });
          }
          // A browser session carries the readable CSRF cookie; never accept a
          // logout with that cookie but no matching double-submit header.
          const csrfCookie = readCookie(req.headers.cookie, OAUTH_CSRF_COOKIE);
          if (csrfCookie) {
            const headerToken = req.headers["x-csrf-token"];
            if (origin !== config.publicOrigin ||
                typeof headerToken !== "string" || headerToken !== csrfCookie) {
              return respond(res, 403, { error: "origin_not_allowed" });
            }
          }
        }
        const headers = { [APPLICATION_CLIENT_IP_HEADER]: clientIp };
        // The callback uses `Accept` only to choose between a browser-readable
        // error page and the machine JSON contract.
        if (typeof req.headers.accept === "string") headers.accept = req.headers.accept;
        // Only the routes that read an existing application session receive the
        // caller cookie. Start/callback must never inherit a caller-provided
        // session id; a successful callback always issues a fresh one.
        if ((oauthPath === OAUTH_SESSION_PATH || oauthPath === OAUTH_LOGOUT_PATH) &&
            typeof req.headers.cookie === "string") {
          headers.cookie = req.headers.cookie;
        }
        const result = await requestAgent({ path, method, timeoutMs: 10_000, headers });
        const forwarded = {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        };
        if (typeof result.headers?.["content-type"] === "string") {
          forwarded["content-type"] = result.headers["content-type"];
        }
        const rawLocation = result.headers?.location;
        if (typeof rawLocation === "string") {
          const safeLocation = safeOAuthLocation(rawLocation, oauthPath, config);
          forwarded.location = safeLocation ?? "/";
          if (safeLocation === null) forwarded["x-oauth-redirect-rejected"] = "1";
        }
        const cookies = safeOAuthCookies(result.headers?.["set-cookie"]);
        if (cookies.length > 0) forwarded["set-cookie"] = cookies;
        res.writeHead(result.status, forwarded);
        res.end(result.data);
        return;
      }

      if (isDelegatedPath(path)) {
        const rawAuth = req.headers.authorization ?? "";
        const ticket = INSTANCE_TICKET.test(rawAuth);
        const browser = !ticket && !SESSION.test(rawAuth) && hasBrowserSession(req.headers);
        if (ticket || browser) {
          if (browser && method !== "GET" && !browserWriteAllowed(req.headers, config)) {
            return respond(res, 403, { error: "origin_not_allowed" });
          }
          const headers = {};
          if (ticket) headers.authorization = rawAuth;
          if (browser) {
            headers.cookie = req.headers.cookie;
            if (typeof req.headers.origin === "string") headers.origin = req.headers.origin;
            if (typeof req.headers["x-csrf-token"] === "string") {
              headers["x-csrf-token"] = req.headers["x-csrf-token"];
            }
          }
          const isAttachmentUpload = /^\/v1\/conversations\/[^/]+\/attachments$/.test(path);
          const isConversationMessage = method === "POST" && /^\/v1\/conversations\/[^/]+\/messages$/.test(path);
          const maxBody = isAskPath(path) || isConversationMessage
            ? ASK_MAX_BODY
            : isAttachmentUpload
              ? ATTACHMENT_MAX_BODY
              : MAX_BODY;
          const body = ["POST", "PATCH"].includes(method)
            ? await collectBody(req, maxBody)
            : undefined;
          if (body === null) return respond(res, 413, { error: "request_too_large" });
          if (isAttachmentUpload) {
            // Multipart bytes are forwarded untouched; the loopback API parses
            // and validates the boundary and supported types.
            headers["content-type"] = req.headers["content-type"] ?? "";
          } else if (body?.length && !/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
            return respond(res, 415, { error: "json_required" });
          }
          if (isAskPath(path)) {
            if (typeof req.headers["last-event-id"] === "string") {
              headers["last-event-id"] = req.headers["last-event-id"];
            }
            await requestAgentStream({
              path, method, body, timeoutMs: ASK_IDLE_TIMEOUT_MS, headers, res,
            });
            return;
          }
          const timeoutMs =
            path === "/v1/models/discover"
              ? 15_000
              : method === "POST" && path.endsWith("/run-now")
                ? 360_000
                : 10_000;
          const result = await requestAgent({ path, method, body, timeoutMs, headers });
          const cleanPath = path.split("?")[0];
          const isAttachmentContent =
            method === "GET" && /^\/v1\/conversations\/[^/]+\/attachments\/[^/]+\/content$/.test(cleanPath);
          if (isAttachmentContent) {
            if (result.data.length > ATTACHMENT_LIMITS.maxFileBytes + 1_048_576) {
              return respond(res, 502, { error: "response_too_large" });
            }
            const forwarded = {
              "content-length": result.data.length,
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
              "x-frame-options": "DENY",
            };
            if (typeof result.headers?.["content-type"] === "string") {
              forwarded["content-type"] = result.headers["content-type"];
            }
            if (typeof result.headers?.["content-disposition"] === "string") {
              forwarded["content-disposition"] = result.headers["content-disposition"];
            }
            res.writeHead(result.status, forwarded);
            res.end(result.data);
            return;
          }
          if (result.data.length > 1_048_576) return respond(res, 502, { error: "response_too_large" });
          res.writeHead(result.status, {
            "content-type": "application/json; charset=utf-8",
            "content-length": result.data.length,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
          });
          res.end(result.data);
          return;
        }
      }

      if (PUBLIC_APPLICATION_GET_PATHS.has(path) || PUBLIC_APPLICATION_POST_PATHS.has(path)) {
        const clientIp = clientAddress(req);
        if (!publicPerIp.allow(clientIp) || !publicGlobal.allow("global")) {
          return respond(res, 429, { error: "rate_limited" }, { "retry-after": "60" });
        }
        let body;
        if (PUBLIC_APPLICATION_POST_PATHS.has(path)) {
          body = await collectBody(req, APPLICATION_LIMITS.maxBodyBytes);
          if (body === null) return respond(res, 413, { error: "request_too_large" });
          if (body.length === 0) return respond(res, 400, { error: "invalid_request" });
          if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
            return respond(res, 415, { error: "json_required" });
          }
        }
        const result = await requestAgent({
          path,
          method,
          body,
          timeoutMs: 10_000,
          headers: { [APPLICATION_CLIENT_IP_HEADER]: clientIp },
        });
        res.writeHead(result.status, {
          "content-type": "application/json; charset=utf-8",
          "content-length": result.data.length,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        });
        res.end(result.data);
        return;
      }

      if (RESOURCE_METADATA_PATHS.has(path)) {
        const result = await requestAgent({
          path,
          method,
          timeoutMs: 10_000,
        });
        res.writeHead(result.status, {
          "content-type": "application/json; charset=utf-8",
          "content-length": result.data.length,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(result.data);
        return;
      }

      if (path === MCP_PATH) {
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== config.portalOrigin && origin !== config.publicOrigin) {
          return respond(res, 403, { error: "origin_not_allowed" });
        }
        const body = method === "POST" ? await collectBody(req, ASK_MAX_BODY) : undefined;
        if (body === null) return respond(res, 413, { error: "request_too_large" });
        if (body?.length && !/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
          return respond(res, 415, { error: "json_required" });
        }
        const forward = {};
        for (const name of MCP_FORWARD_HEADERS) {
          if (typeof req.headers[name] === "string") forward[name] = req.headers[name];
        }
        await requestAgentStream({
          path: MCP_PATH,
          method,
          body,
          timeoutMs: ASK_IDLE_TIMEOUT_MS,
          headers: forward,
          res,
        });
        return;
      }

      const bearer = req.headers.authorization ?? "";
      if (!SESSION.test(bearer)) return respond(res, 401, { error: "authentication_required" });
      const auth = await authenticate(bearer);
      if (auth.status !== 200) {
        const status = auth.status === 401 ? 401 : auth.status === 403 ? 403 : 503;
        return respond(res, status, { error: "not_authorized" });
      }
      const ask = isAskPath(path);
      // Ask is open to every active account; management surfaces stay owner
      // only. A valid non-owner session is a 403 here, not a leaked 404.
      if (!ask && auth.accountId !== config.ownerId) {
        return respond(res, 403, { error: "not_authorized" });
      }
      // Native apps send no Origin; a present Origin must still be the portal.
      const origin = req.headers.origin;
      if (method !== "GET" && origin !== undefined && origin !== config.portalOrigin) {
        return respond(res, 403, { error: "origin_not_allowed" });
      }
      const body = ["POST", "PATCH"].includes(method)
        ? await collectBody(req, ask ? ASK_MAX_BODY : MAX_BODY)
        : undefined;
      if (body === null) return respond(res, 413, { error: "request_too_large" });
      if (body?.length && !/^application\/json(?:;|$)/i.test(req.headers["content-type"] ?? "")) {
        return respond(res, 415, { error: "json_required" });
      }
      if (ask) {
        // Ask responses stream frame by frame with an idle (not total) timeout.
        // `Last-Event-ID` is the only client header the upstream needs.
        const forward = {};
        if (typeof req.headers["last-event-id"] === "string") {
          forward["last-event-id"] = req.headers["last-event-id"];
        }
        await requestAgentStream({
          path, method, body, timeoutMs: ASK_IDLE_TIMEOUT_MS,
          accountId: auth.accountId, headers: forward, res,
        });
        return;
      }
      // The existing run-now API resolves only after research and delivery
      // reach a terminal state. A 10s timeout reports a false failure while
      // the costly run continues, inviting accidental duplicate triggers.
      const timeoutMs =
        path === "/v1/models/discover"
          ? 15_000
          : method === "POST" && path.endsWith("/run-now")
            ? 360_000
            : 10_000;
      const result = await requestAgent({ path, method, body, timeoutMs, accountId: auth.accountId });
      if (result.data.length > 1_048_576) return respond(res, 502, { error: "response_too_large" });
      res.writeHead(result.status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": result.data.length, "cache-control": "no-store",
        "x-content-type-options": "nosniff", "x-frame-options": "DENY",
      });
      res.end(result.data);
    } catch {
      if (res.destroyed) return;
      if (!res.headersSent) return respond(res, 503, { error: "gateway_unavailable" });
      if (!res.writableEnded) res.destroy();
    }
  }
  return {
    async start(port = config.port) {
      if (server) throw new Error("already started");
      const created = createServer((req, res) => { void handle(req, res); });
      await new Promise((resolve, reject) => {
        created.once("error", reject);
        created.listen(port, "127.0.0.1", resolve);
      });
      server = created;
      return "http://127.0.0.1:" + created.address().port;
    },
    async stop() {
      if (!server) return;
      const current = server;
      server = null;
      await new Promise((resolve, reject) => current.close(err => err ? reject(err) : resolve()));
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const config = loadOwnerGatewayConfig();
  // The image copies the Vite build to /app/web/dist; an explicit empty
  // CLOUD_AGENT_WEB_ROOT disables static serving for a backend-only run.
  const defaultWebRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  const webRoot = "CLOUD_AGENT_WEB_ROOT" in process.env
    ? process.env.CLOUD_AGENT_WEB_ROOT
    : defaultWebRoot;
  const gateway = createOwnerGateway({ config, webRoot: webRoot || null });
  await gateway.start();
  process.stdout.write(JSON.stringify({ event: "owner_gateway_started", port: config.port }) + "\n");
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => { void gateway.stop().then(() => process.exit(0), () => process.exit(1)); });
  }
}
