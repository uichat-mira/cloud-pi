/**
 * Bearer authentication for the MCP endpoint (AGT-109).
 *
 * Two credential kinds are accepted:
 *
 * - a Mira Cloud session (`Bearer mcs_v1…`), verified by the loopback Cloud
 *   Auth session endpoint, exactly like the owner gateway does;
 * - a Mira ID application service credential (compact EdDSA JWS), verified
 *   offline against the configured JWKS and bound to this instance's APP_ID,
 *   serviceId, resource and `ask.read` scope.
 *
 * The caller's identity always comes from the credential. No request argument
 * can select or override an account.
 */
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";

const SESSION_BEARER = /^Bearer (mcs_v1\.[A-Za-z0-9._-]{12,1024})$/;
const JWT_BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const AUTH_CACHE_TTL_MS = 45_000;
const JWKS_CACHE_TTL_MS = 300_000;
const CLOCK_SKEW_SECONDS = 30;
const KNOWN_CLAIMS = new Set([
  "iss",
  "sub",
  "device_id",
  "aud",
  "app_id",
  "service_id",
  "resource",
  "scope",
  "iat",
  "nbf",
  "exp",
]);

export const AUTH_FAILURE = Object.freeze({
  MISSING: "missing_credential",
  INVALID: "invalid_credential",
  EXPIRED: "credential_expired",
  AUDIENCE: "wrong_audience",
  ISSUER: "wrong_issuer",
  APP: "wrong_app",
  SERVICE: "wrong_service",
  RESOURCE: "wrong_resource",
  SCOPE: "insufficient_scope",
  UNAVAILABLE: "auth_unavailable",
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function decodeJsonSegment(segment) {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function parseScope(value) {
  if (Array.isArray(value)) {
    return value.filter((entry) => typeof entry === "string");
  }
  if (typeof value === "string") {
    return value.split(/\s+/).filter(Boolean);
  }
  return [];
}

function challenge(config, { error, description } = {}) {
  const parts = ['Bearer realm="mira-cloud-pi"', `resource_metadata="${config.resourceMetadataUrl}"`];
  if (error) parts.push(`error="${error}"`);
  if (config.scope) parts.push(`scope="${config.scope}"`);
  if (description) parts.push(`error_description="${description}"`);
  return parts.join(", ");
}

export function unauthorized(config, reason, description = "authentication required") {
  const error = reason === AUTH_FAILURE.SCOPE ? "insufficient_scope" : undefined;
  return {
    ok: false,
    status: reason === AUTH_FAILURE.SCOPE ? 403 : 401,
    reason,
    challenge: challenge(config, { error, description }),
  };
}

function failed(config, reason, description) {
  if (reason === AUTH_FAILURE.SCOPE) return unauthorized(config, reason, description);
  return unauthorized(config, reason, description);
}

async function fetchJwks(config, fetchImpl, cache, nowMs) {
  if (!config.jwksUrl) return null;
  const cached = cache.jwks;
  if (cached && nowMs - cached.at < JWKS_CACHE_TTL_MS) return cached.value;
  try {
    const response = await fetchImpl(config.jwksUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });
    if (response.status !== 200) return null;
    const value = await response.json();
    if (!isPlainObject(value) || !Array.isArray(value.keys)) return null;
    cache.jwks = { value, at: nowMs };
    return value;
  } catch {
    return null;
  }
}

function findJwk(jwks, kid) {
  if (!Array.isArray(jwks?.keys)) return null;
  if (kid === undefined) return jwks.keys.length === 1 ? jwks.keys[0] : null;
  return jwks.keys.find((key) => key?.kid === kid) ?? null;
}

function verifyCompactJws(token, jwks) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = decodeJsonSegment(parts[0]);
  const payload = decodeJsonSegment(parts[1]);
  if (!isPlainObject(header) || !isPlainObject(payload)) return null;
  if (header.alg !== "EdDSA") return null;
  const jwk = findJwk(jwks, header.kid);
  if (!jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") return null;
  let key;
  try {
    key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
  } catch {
    return null;
  }
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "ascii");
  let signature;
  try {
    signature = Buffer.from(parts[2], "base64url");
  } catch {
    return null;
  }
  try {
    if (!verifySignature(null, signingInput, key, signature)) return null;
  } catch {
    return null;
  }
  return payload;
}

/**
 * Validate an application service credential for this exact instance.
 *
 * @returns {{ok:true, accountId:string, claims:object, authType:"service"} | {ok:false, status:number, reason:string, challenge:string}}
 */
export function verifyApplicationServiceCredential(token, config, { jwks, nowMs = Date.now() } = {}) {
  const payload = verifyCompactJws(token, jwks);
  if (!payload) return failed(config, AUTH_FAILURE.INVALID, "credential signature or shape is invalid");

  const nowSeconds = Math.floor(nowMs / 1_000);
  if (!Number.isFinite(payload.exp) || payload.exp <= nowSeconds - CLOCK_SKEW_SECONDS) {
    return failed(config, AUTH_FAILURE.EXPIRED, "credential has expired");
  }
  if (Number.isFinite(payload.nbf) && payload.nbf > nowSeconds + CLOCK_SKEW_SECONDS) {
    return failed(config, AUTH_FAILURE.INVALID, "credential is not valid yet");
  }
  if (payload.iss !== config.issuer) return failed(config, AUTH_FAILURE.ISSUER, "credential issuer is not trusted");
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(config.resource)) {
    return failed(config, AUTH_FAILURE.AUDIENCE, "credential audience is not this MCP resource");
  }
  if (!config.appId || payload.app_id !== config.appId) {
    return failed(config, AUTH_FAILURE.APP, "credential app_id is not this instance");
  }
  if (payload.service_id !== config.serviceId) {
    return failed(config, AUTH_FAILURE.SERVICE, "credential service_id is not this service");
  }
  if (payload.resource !== config.resource) {
    return failed(config, AUTH_FAILURE.RESOURCE, "credential resource is not this MCP resource");
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    return failed(config, AUTH_FAILURE.INVALID, "credential subject is missing");
  }
  for (const key of Object.keys(payload)) {
    if (!KNOWN_CLAIMS.has(key)) return failed(config, AUTH_FAILURE.INVALID, "credential contains unknown claims");
  }
  if (!parseScope(payload.scope).includes(config.scope)) {
    return failed(config, AUTH_FAILURE.SCOPE, `credential requires scope ${config.scope}`);
  }
  return { ok: true, accountId: payload.sub, claims: payload, authType: "service" };
}

/**
 * Create the request authenticator. `verifySession`, `verifyServiceCredential`
 * and `authorizeAccount` are injectable seams for tests; production defaults
 * call the real loopback Cloud Auth service and verify EdDSA locally.
 */
export function createMcpAuthenticator({
  config,
  fetchImpl = fetch,
  now = () => Date.now(),
  verifySession,
  verifyServiceCredential,
  authorizeAccount,
  logger = {},
} = {}) {
  if (!config) throw new TypeError("MCP authenticator requires config");
  const cache = { jwks: null, sessions: new Map() };

  async function sessionIdentity(token) {
    if (verifySession) {
      const result = await verifySession(token);
      if (result && result.status === 200 && typeof result.accountId === "string" && result.accountId) {
        return { accountId: result.accountId };
      }
      return null;
    }
    const nowMs = now();
    const digest = createCacheKey(token);
    const cached = cache.sessions.get(digest);
    if (cached && nowMs - cached.at < AUTH_CACHE_TTL_MS) return { accountId: cached.accountId };
    if (cached) cache.sessions.delete(digest);
    try {
      const response = await fetchImpl(`${config.authOrigin}/v1/auth/session`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
      });
      if (response.status === 401 || response.status === 403) return null;
      if (response.status !== 200) return { unavailable: true };
      const data = await response.json();
      const accountId = data?.account?.id;
      if (typeof accountId !== "string" || accountId.length === 0) return { unavailable: true };
      cache.sessions.set(digest, { accountId, at: nowMs });
      for (const [key, entry] of cache.sessions) {
        if (nowMs - entry.at >= AUTH_CACHE_TTL_MS) cache.sessions.delete(key);
      }
      return { accountId };
    } catch (error) {
      logger.warn?.(`mcp: session verification unavailable (${error?.name ?? "Error"})`);
      return { unavailable: true };
    }
  }

  async function serviceIdentity(token) {
    if (!verifyServiceCredential) {
      const nowMs = now();
      const jwks = await fetchJwks(config, fetchImpl, cache, nowMs);
      if (!jwks) return { unavailable: true, reason: AUTH_FAILURE.UNAVAILABLE };
      return verifyApplicationServiceCredential(token, config, { jwks, nowMs });
    }
    const result = await verifyServiceCredential(token);
    if (!result || result.ok !== true) {
      return {
        ok: false,
        status: result?.status ?? 401,
        reason: result?.reason ?? AUTH_FAILURE.INVALID,
        challenge: result?.challenge ?? challenge(config, { description: "service credential is invalid" }),
      };
    }
    if (typeof result.accountId !== "string" || result.accountId.length === 0) {
      return failed(config, AUTH_FAILURE.INVALID, "service credential subject is missing");
    }
    return result;
  }

  async function authenticate(authorization) {
    if (typeof authorization !== "string" || authorization.length === 0) {
      return unauthorized(config, AUTH_FAILURE.MISSING, "bearer credential is required");
    }
    const jwt = JWT_BEARER.exec(authorization);
    if (jwt) {
      const result = await serviceIdentity(jwt[1]);
      if (result?.unavailable) {
        return {
          ok: false,
          status: 503,
          reason: AUTH_FAILURE.UNAVAILABLE,
          challenge: challenge(config, { description: "credential verification is unavailable" }),
        };
      }
      if (!result.ok) return result;
      return await authorize(result);
    }
    const session = SESSION_BEARER.exec(authorization);
    if (!session) return unauthorized(config, AUTH_FAILURE.INVALID, "bearer credential is malformed");
    const identity = await sessionIdentity(session[1]);
    if (identity?.unavailable) {
      return {
        ok: false,
        status: 503,
        reason: AUTH_FAILURE.UNAVAILABLE,
        challenge: challenge(config, { description: "session verification is unavailable" }),
      };
    }
    if (!identity) return unauthorized(config, AUTH_FAILURE.INVALID, "session is invalid or expired");
    return await authorize({ ok: true, accountId: identity.accountId, claims: null, authType: "session" });
  }

  async function authorize(result) {
    if (typeof authorizeAccount === "function") {
      const allowed = await authorizeAccount(result.accountId, result.claims, result.authType);
      if (allowed !== true) return unauthorized(config, AUTH_FAILURE.SCOPE, "account is not authorized for this service");
    }
    return result;
  }

  return { authenticate, challenge: (options) => challenge(config, options) };
}

function createCacheKey(token) {
  // A token may be long; a stable digest keeps the cache key bounded without
  // retaining the bearer itself in an inspectable map key.
  return createHash("sha256").update(token).digest("hex");
}
