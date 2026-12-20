/**
 * MCP server configuration (AGT-109).
 *
 * Values are names, origins and bounds only; no credential is read here. The
 * public origin is the canonical resource base used both in `WWW-Authenticate`
 * resource metadata and in the application service credential audience check.
 */

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_SERVICE_ID = "ask";
export const MCP_SCOPE = "ask.read";
export const MCP_RESOURCE_PATH = "/mcp";
export const MCP_RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

export const MCP_ENV = Object.freeze({
  publicOrigin: "CLOUD_AGENT_PUBLIC_ORIGIN",
  issuer: "CLOUD_AGENT_MCP_ISSUER",
  appId: "CLOUD_AGENT_APP_ID",
  jwksUrl: "CLOUD_AGENT_MCP_JWKS_URL",
  authOrigin: "CLOUD_AGENT_AUTH_ORIGIN",
  toolTimeoutMs: "CLOUD_AGENT_MCP_TOOL_TIMEOUT_MS",
  pageSize: "CLOUD_AGENT_MCP_PAGE_SIZE",
});

export const MCP_DEFAULTS = Object.freeze({
  publicOrigin: "https://pi.6260381.xyz",
  issuer: "mira:cloud-auth",
  // Official Mira Cloud Auth JWKS (public keys only). Servers deployed without
  // an explicit override must still be able to verify instance tickets.
  jwksUrl: "https://cloud-auth.tomzlab.cn/.well-known/jwks.json",
  authOrigin: "http://127.0.0.1:8788",
  toolTimeoutMs: 240_000,
  pageSize: 50,
  maxPageSize: 100,
});

const present = (value) => (typeof value === "string" ? value.trim() : "");

function exactHttpsOrigin(raw, field) {
  const value = present(raw);
  if (!value) return undefined;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} must be an exact https origin`);
  }
  if (url.protocol !== "https:" || url.origin !== value || url.username || url.password) {
    throw new Error(`${field} must be an exact https origin`);
  }
  return value;
}

function httpOrigin(raw, field, fallback) {
  const value = present(raw);
  if (!value) return fallback;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} must be an http(s) origin`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== value) {
    throw new Error(`${field} must be an http(s) origin`);
  }
  return value;
}

function positiveInteger(raw, fallback, { field, max }) {
  const value = present(raw);
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${field} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${field} must be a positive integer no larger than ${max}`);
  }
  return parsed;
}

/**
 * Build the MCP settings from an environment-like object.
 *
 * `appId` is intentionally optional: session tokens need no application
 * identity, while application service credentials are rejected until the
 * registered instance identity is configured.
 */
export function loadMcpConfig(env = process.env) {
  const publicOrigin = exactHttpsOrigin(
    present(env[MCP_ENV.publicOrigin]) || MCP_DEFAULTS.publicOrigin,
    MCP_ENV.publicOrigin,
  );
  const authOrigin = httpOrigin(env[MCP_ENV.authOrigin], MCP_ENV.authOrigin, MCP_DEFAULTS.authOrigin);
  const toolTimeoutMs = positiveInteger(env[MCP_ENV.toolTimeoutMs], MCP_DEFAULTS.toolTimeoutMs, {
    field: MCP_ENV.toolTimeoutMs,
    max: 900_000,
  });
  const pageSize = positiveInteger(env[MCP_ENV.pageSize], MCP_DEFAULTS.pageSize, {
    field: MCP_ENV.pageSize,
    max: MCP_DEFAULTS.maxPageSize,
  });
  return Object.freeze({
    protocolVersion: MCP_PROTOCOL_VERSION,
    serviceId: MCP_SERVICE_ID,
    scope: MCP_SCOPE,
    publicOrigin,
    resource: `${publicOrigin}${MCP_RESOURCE_PATH}`,
    resourceMetadataUrl: `${publicOrigin}${MCP_RESOURCE_METADATA_PATH}`,
    issuer: present(env[MCP_ENV.issuer]) || MCP_DEFAULTS.issuer,
    appId: present(env[MCP_ENV.appId]) || null,
    jwksUrl: present(env[MCP_ENV.jwksUrl]) || MCP_DEFAULTS.jwksUrl,
    authOrigin,
    toolTimeoutMs,
    pageSize,
  });
}
