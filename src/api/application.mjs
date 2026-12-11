/**
 * Mira ID application manifest (AGT-108).
 *
 * The manifest is a published discovery document: Mira ID fetches it from the
 * public origin and validates it strictly. It is therefore built from these
 * constants and the persisted application identity — never hand-written in a
 * second place — so `appId` cannot drift from `app-identity.json`.
 */
export const APPLICATION_ORIGIN = "https://pi.6260381.xyz";
export const APPLICATION_HOME_URL = `${APPLICATION_ORIGIN}/`;
export const APPLICATION_PROJECT_ID = "cloud-pi";
export const APPLICATION_NAME = "Mira Cloud Pi";
export const APPLICATION_DESCRIPTION = "自托管的 Mira 云 Agent 运行时";
export const APPLICATION_MANIFEST_REVISION = 1;
export const APPLICATION_OAUTH_CLIENT_ID = "cloud-pi-6260381";
export const APPLICATION_REDIRECT_URIS = Object.freeze([`${APPLICATION_ORIGIN}/oauth/callback`]);
export const APPLICATION_VERIFICATION_ENDPOINT = `${APPLICATION_ORIGIN}/mira/verify-registration`;
export const APPLICATION_SERVICE_ENDPOINT = `${APPLICATION_ORIGIN}/mcp`;

/** Registration proof is a tiny JSON object; anything larger is a rejection. */
export const APPLICATION_VERIFY_MAX_BODY = 1024;

/**
 * Build the strict manifest for one application identity.
 *
 * The `/mcp` service is declared because Mira ID needs a stable service target,
 * but this card does not implement the MCP server; callers receive a clear
 * unimplemented response instead of a fabricated capability.
 */
export function buildApplicationManifest({ appId } = {}) {
  if (typeof appId !== "string" || appId.length === 0) {
    throw new TypeError("appId is required to build the application manifest");
  }
  return Object.freeze({
    schemaVersion: "1",
    appId,
    projectId: APPLICATION_PROJECT_ID,
    name: APPLICATION_NAME,
    description: APPLICATION_DESCRIPTION,
    homeUrl: APPLICATION_HOME_URL,
    manifestRevision: APPLICATION_MANIFEST_REVISION,
    oauth: Object.freeze({
      clientId: APPLICATION_OAUTH_CLIENT_ID,
      redirectUris: APPLICATION_REDIRECT_URIS,
    }),
    registrationVerification: Object.freeze({
      endpoint: APPLICATION_VERIFICATION_ENDPOINT,
    }),
    services: Object.freeze([
      Object.freeze({
        serviceId: "ask",
        name: "问答服务",
        type: "mcp",
        protocol: Object.freeze({
          name: "mcp",
          version: "2026-07-28",
          endpoint: APPLICATION_SERVICE_ENDPOINT,
        }),
        resource: APPLICATION_SERVICE_ENDPOINT,
        scopes: Object.freeze(["ask.read"]),
        targets: Object.freeze(["mobile", "desktop"]),
      }),
    ]),
  });
}
