/**
 * Public Mira application surface (AGT-108).
 *
 * Two unauthenticated endpoints let Mira ID discover and register this
 * instance:
 *
 *   GET  /.well-known/mira-application   → strict manifest
 *   POST /mira/verify-registration       → constant-time APP_ID/AppSecret check
 *
 * The instance identity is generated once and persisted under
 * `CLOUD_AGENT_STATE_DIR/app-identity.json`. Only the manifest's public `appId`
 * is ever returned; `appSecret` is never logged, served or forwarded.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, link, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { MCP_DEFAULTS } from "../mcp/config.mjs";
import { buildMcpServiceDeclaration } from "../mcp/declaration.mjs";
import { buildConversationServiceDeclaration } from "./conversation.mjs";
import { createWindowRateLimiter } from "../api/rate-limit.mjs";

export const MIRA_APPLICATION_MANIFEST_PATH = "/.well-known/mira-application";
export const MIRA_REGISTRATION_VERIFY_PATH = "/mira/verify-registration";
export const APPLICATION_IDENTITY_FILE = "app-identity.json";
export const APPLICATION_IDENTITY_ENV = "CLOUD_AGENT_STATE_DIR";
export const APPLICATION_STATE_DEFAULT = ".work/cloud-agent";
/** Set by the gateway from the transport peer; never accepted from a client as identity. */
export const APPLICATION_CLIENT_IP_HEADER = "x-cloud-client-ip";

export const APPLICATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/;
export const APPLICATION_SECRET_MIN_LENGTH = 16;
export const APPLICATION_SECRET_MAX_LENGTH = 512;

export const APPLICATION_LIMITS = Object.freeze({
  /** Public verification bodies carry two short strings, never a prompt. */
  maxBodyBytes: 1024,
  failuresPerWindow: 10,
  failureWindowMs: 60_000,
});

export const APPLICATION_FIXED = Object.freeze({
  schemaVersion: "1",
  projectId: "cloud-pi",
  name: "烤派",
  description: "由 Mira 支持的云端智能体",
  manifestRevision: 3,
  oauthClientId: "cloud-pi-6260381",
  oauthCallbackPath: "/oauth/callback",
});

const PUBLIC_ORIGIN = MCP_DEFAULTS.publicOrigin;

function present(value) {
  return typeof value === "string" ? value.trim() : "";
}

function exactHttpsOrigin(value) {
  const raw = present(value) || PUBLIC_ORIGIN;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("application public origin must be an exact HTTPS origin");
  }
  if (url.protocol !== "https:" || url.origin !== raw || url.username || url.password) {
    throw new Error("application public origin must be an exact HTTPS origin");
  }
  return raw;
}

function digest(value) {
  return createHash("sha256").update(String(value), "utf8").digest();
}

export function isValidApplicationId(value) {
  return typeof value === "string" && APPLICATION_ID_PATTERN.test(value);
}

function isValidApplicationSecret(value) {
  return typeof value === "string" &&
    value.length >= APPLICATION_SECRET_MIN_LENGTH &&
    value.length <= APPLICATION_SECRET_MAX_LENGTH;
}

export function resolveApplicationStateDir({ stateDir, env = process.env } = {}) {
  if (typeof stateDir === "string" && stateDir.trim()) return resolve(stateDir.trim());
  const fromEnv = env?.[APPLICATION_IDENTITY_ENV];
  if (typeof fromEnv === "string" && fromEnv.trim()) return resolve(fromEnv.trim());
  return resolve(APPLICATION_STATE_DEFAULT);
}

export function applicationIdentityPath({ stateDir, env = process.env } = {}) {
  return join(resolveApplicationStateDir({ stateDir, env }), APPLICATION_IDENTITY_FILE);
}

/**
 * Generate an `applicationIdSchema`-compatible, origin-independent id. The
 * suffix is random so two deployments never share an identity by accident.
 */
export function generateApplicationId({ random = randomBytes } = {}) {
  return `cloud-pi-${Buffer.from(random(9)).toString("hex")}`;
}

export function generateApplicationSecret({ random = randomBytes } = {}) {
  return Buffer.from(random(32)).toString("base64url");
}

function validateIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const appId = value.appId;
  const appSecret = value.appSecret;
  if (!isValidApplicationId(appId) || !isValidApplicationSecret(appSecret)) return null;
  return { appId, appSecret };
}

async function publishNewIdentity(file, identity) {
  const directory = dirname(file);
  const temporary = join(directory, `.${APPLICATION_IDENTITY_FILE}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(identity)}\n`, "utf8");
    await handle.chmod(0o600);
    // Publish only a complete file. A concurrent first start may already
    // have installed its identity, which rename() would silently replace.
    await link(temporary, file);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  } finally {
    await handle.close();
    await rm(temporary, { force: true });
  }
}

async function enforcePermissions(file, logger) {
  const info = await stat(file);
  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    // Contents are never logged. The operator only needs to know the file was
    // world/group accessible and has been repaired.
    logger.warn?.("application identity file permissions were too broad; tightening to 0600");
  }
  if (mode !== 0o600) {
    await chmod(file, 0o600);
    const tightened = (await stat(file)).mode & 0o777;
    if (tightened !== 0o600) {
      throw Object.assign(new Error("application identity file permissions cannot be tightened to 0600"), {
        code: "app_identity_permission_error",
      });
    }
    return mode !== 0o600;
  }
  return false;
}

/**
 * Load the persisted instance identity, generating it exactly once when absent.
 *
 * Permission policy: an over-broad existing file is repaired in place with a
 * warning instead of aborting startup. Deleting or regenerating it would change
 * the public APP_ID, while refusing to start over a fixable mode bit would turn
 * a safe, reversible repair into an outage. If the mode still cannot be made
 * 0600 the load fails, because serving a readable-to-others secret is not an
 * acceptable degraded state.
 *
 * @param {{
 *   stateDir?: string,
 *   env?: Record<string,string|undefined>,
 *   logger?: { warn?: (message: string) => void },
 *   random?: (size: number) => Buffer,
 * }} [options]
 */
export async function loadOrCreateApplicationIdentity({
  stateDir,
  env = process.env,
  logger = {},
  random = randomBytes,
} = {}) {
  const directory = resolveApplicationStateDir({ stateDir, env });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const file = join(directory, APPLICATION_IDENTITY_FILE);

  let existing;
  try {
    existing = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    const candidate = {
      appId: generateApplicationId({ random }),
      appSecret: generateApplicationSecret({ random }),
    };
    if (await publishNewIdentity(file, candidate)) {
      return Object.freeze({ ...candidate, created: true, permissionTightened: false });
    }
    existing = await readFile(file, "utf8");
  }

  let parsed;
  try {
    parsed = JSON.parse(existing);
  } catch {
    throw Object.assign(new Error("application identity file is not valid JSON"), {
      code: "app_identity_invalid",
    });
  }
  const identity = validateIdentity(parsed);
  if (!identity) {
    throw Object.assign(new Error("application identity file is missing a valid appId or appSecret"), {
      code: "app_identity_invalid",
    });
  }
  const tightened = await enforcePermissions(file, logger);
  return Object.freeze({ ...identity, created: false, permissionTightened: tightened });
}

/**
 * Build the manifest from the instance identity plus the shared MCP service
 * declaration. No field is copied from a hand-written second manifest.
 */
export function buildApplicationManifest({
  appId,
  publicOrigin = PUBLIC_ORIGIN,
  mcpDeclaration = buildMcpServiceDeclaration,
  conversationDeclaration = buildConversationServiceDeclaration,
} = {}) {
  if (!isValidApplicationId(appId)) throw new TypeError("appId is not a valid application id");
  const origin = exactHttpsOrigin(publicOrigin);
  return Object.freeze({
    schemaVersion: APPLICATION_FIXED.schemaVersion,
    appId,
    projectId: APPLICATION_FIXED.projectId,
    name: APPLICATION_FIXED.name,
    description: APPLICATION_FIXED.description,
    homeUrl: `${origin}/`,
    iconUrl: `${origin}/brand/icon.png`,
    manifestRevision: APPLICATION_FIXED.manifestRevision,
    oauth: Object.freeze({
      clientId: APPLICATION_FIXED.oauthClientId,
      redirectUris: Object.freeze([`${origin}${APPLICATION_FIXED.oauthCallbackPath}`]),
    }),
    registrationVerification: Object.freeze({
      endpoint: `${origin}${MIRA_REGISTRATION_VERIFY_PATH}`,
    }),
    services: Object.freeze([
      mcpDeclaration({ publicOrigin: origin }),
      conversationDeclaration({ publicOrigin: origin }),
    ]),
  });
}

function requestBodyError(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "request body must be a JSON object";
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes("appId") || !keys.includes("appSecret")) {
    return "appId and appSecret are required";
  }
  if (!isValidApplicationId(body.appId)) return "appId is invalid";
  if (!isValidApplicationSecret(body.appSecret)) return "appSecret is invalid";
  return null;
}

/**
 * HTTP handler for the two public application routes.
 *
 * Verification failures are intentionally indistinguishable: malformed input is
 * a 400, while any credential mismatch is the same 401 body. Failed attempts are
 * rate limited per client address; successful attempts are not.
 */
export function createMiraApplicationService({
  identity,
  publicOrigin = PUBLIC_ORIGIN,
  now = () => Date.now(),
  limits = APPLICATION_LIMITS,
  logger = {},
} = {}) {
  if (!identity || !isValidApplicationId(identity.appId) || !isValidApplicationSecret(identity.appSecret)) {
    throw new TypeError("a valid application identity is required");
  }
  const manifest = buildApplicationManifest({ appId: identity.appId, publicOrigin });
  const idDigest = digest(identity.appId);
  const secretDigest = digest(identity.appSecret);
  const failures = createWindowRateLimiter({
    limit: limits.failuresPerWindow,
    windowMs: limits.failureWindowMs,
    now,
  });

  function credentialsMatch(appId, appSecret) {
    const candidateId = digest(appId);
    const candidateSecret = digest(appSecret);
    const idMatches = timingSafeEqual(candidateId, idDigest);
    const secretMatches = timingSafeEqual(candidateSecret, secretDigest);
    return idMatches && secretMatches;
  }

  function clientKey(headers, clientIp) {
    const header = headers?.[APPLICATION_CLIENT_IP_HEADER];
    const value = typeof header === "string" ? header.trim() : "";
    const candidate = value || present(clientIp) || "unknown";
    return candidate.slice(0, 128);
  }

  function methodNotAllowed(allow) {
    return { status: 405, body: { error: "method_not_allowed" }, headers: { allow } };
  }

  async function handleHttp({ method, pathname, headers = {}, body, clientIp } = {}) {
    if (pathname === MIRA_APPLICATION_MANIFEST_PATH) {
      if (String(method ?? "").toUpperCase() !== "GET") return methodNotAllowed("GET");
      return {
        status: 200,
        body: manifest,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      };
    }
    if (pathname === MIRA_REGISTRATION_VERIFY_PATH) {
      if (String(method ?? "").toUpperCase() !== "POST") return methodNotAllowed("POST");
      const key = clientKey(headers, clientIp);
      if (failures.isBlocked(key)) {
        return {
          status: 429,
          body: { error: "rate_limited" },
          headers: { "content-type": "application/json; charset=utf-8", "retry-after": "60" },
        };
      }
      const invalid = requestBodyError(body);
      if (invalid) return { status: 400, body: { error: "invalid_request" } };
      if (!credentialsMatch(body.appId, body.appSecret)) {
        failures.hit(key);
        return { status: 401, body: { error: "invalid_credentials" } };
      }
      return {
        status: 200,
        body: { ok: true, appId: identity.appId },
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      };
    }
    return { status: 404, body: { error: "not_found" } };
  }

  return {
    handleHttp,
    manifest,
    verifyCredentials: credentialsMatch,
    identity: Object.freeze({ appId: identity.appId }),
    logger,
  };
}
