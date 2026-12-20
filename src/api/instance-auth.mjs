/**
 * Mira ID instance short-ticket authentication for conversation endpoints
 * (AGT-117).
 *
 * Conversation and memory endpoints accept **only** an application service
 * credential (a compact EdDSA JWS) minted for this exact instance. A bare Cloud
 * Auth session (`mcs_v1…`) is rejected before any verification is attempted.
 *
 * The ticket is bound to four pinned values and a scope:
 *
 *   issuer     = mira:cloud-auth
 *   app_id     = this instance's registered APP_ID
 *   service_id = conversation
 *   resource   = <public origin>/v1
 *   scope      = conversation
 *
 * Identity is the `sub` claim only. No request body or header can override it.
 * Verification is offline against a cached JWKS; a revoked ticket stays valid
 * until its own `exp`, so the maximum revocation lag is the ticket TTL.
 */
import { createMcpAuthenticator } from "../mcp/auth.mjs";
import { MCP_DEFAULTS, MCP_RESOURCE_METADATA_PATH } from "../mcp/config.mjs";
import {
  CONVERSATION_RESOURCE_PATH,
  CONVERSATION_SCOPE,
  CONVERSATION_SERVICE_ID,
} from "../mira/conversation.mjs";

export { CONVERSATION_RESOURCE_PATH, CONVERSATION_SCOPE, CONVERSATION_SERVICE_ID };

export const INSTANCE_TICKET_BEARER = /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export const CONVERSATION_ENV = Object.freeze({
  publicOrigin: "CLOUD_AGENT_PUBLIC_ORIGIN",
  issuer: "CLOUD_AGENT_MCP_ISSUER",
  appId: "CLOUD_AGENT_APP_ID",
  jwksUrl: "CLOUD_AGENT_MCP_JWKS_URL",
});

const present = (value) => (typeof value === "string" ? value.trim() : "");

function exactHttpsOrigin(raw, field) {
  const value = present(raw) || MCP_DEFAULTS.publicOrigin;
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

/** True only for a compact JWS bearer; a session token never matches. */
export function isInstanceTicketBearer(value) {
  return typeof value === "string" && INSTANCE_TICKET_BEARER.test(value);
}

/**
 * @param {Record<string,string|undefined>} [env]
 * @param {{ appId?: string|null, publicOrigin?: string }} [options]
 */
export function loadConversationAuthConfig(env = process.env, { appId, publicOrigin } = {}) {
  const origin = exactHttpsOrigin(
    publicOrigin ?? present(env[CONVERSATION_ENV.publicOrigin]) ?? MCP_DEFAULTS.publicOrigin,
    CONVERSATION_ENV.publicOrigin,
  );
  const resolvedAppId = present(appId) || present(env[CONVERSATION_ENV.appId]) || null;
  return Object.freeze({
    issuer: present(env[CONVERSATION_ENV.issuer]) || MCP_DEFAULTS.issuer,
    appId: resolvedAppId,
    serviceId: CONVERSATION_SERVICE_ID,
    scope: CONVERSATION_SCOPE,
    publicOrigin: origin,
    resource: `${origin}${CONVERSATION_RESOURCE_PATH}`,
    resourceMetadataUrl: `${origin}${MCP_RESOURCE_METADATA_PATH}`,
    jwksUrl: present(env[CONVERSATION_ENV.jwksUrl]) || MCP_DEFAULTS.jwksUrl,
  });
}

function rejectChallenge(config, description) {
  const parts = ['Bearer realm="mira-cloud-pi"', `resource_metadata="${config.resourceMetadataUrl}"`];
  if (config.scope) parts.push(`scope="${config.scope}"`);
  if (description) parts.push(`error_description="${description}"`);
  return parts.join(", ");
}

/**
 * Create a ticket-only authenticator. `verifyServiceCredential` is an injectable
 * seam used by tests; production verifies EdDSA against the JWKS.
 *
 * @param {{ config: object, fetchImpl?: Function, verifyServiceCredential?: Function,
 *   now?: () => number, logger?: object }} options
 */
export function createInstanceTicketAuthenticator({
  config,
  fetchImpl,
  verifyServiceCredential,
  now = () => Date.now(),
  logger = {},
} = {}) {
  if (!config || typeof config.serviceId !== "string") {
    throw new TypeError("instance ticket authenticator requires a config");
  }
  const inner = createMcpAuthenticator({
    config,
    now,
    logger,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(verifyServiceCredential ? { verifyServiceCredential } : {}),
  });

  async function authenticate(authorization) {
    if (!isInstanceTicketBearer(authorization)) {
      // A missing credential, a `mcs_v1` session or a malformed bearer is
      // indistinguishable to the caller: no resource existence is revealed.
      return {
        ok: false,
        status: 401,
        reason: "invalid_credential",
        challenge: rejectChallenge(config, "a Mira ID instance ticket is required"),
      };
    }
    return await inner.authenticate(authorization);
  }

  return {
    authenticate,
    config,
    challenge: (options) => rejectChallenge(config, options?.description),
  };
}
