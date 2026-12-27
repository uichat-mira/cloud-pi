import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAskService } from "../../src/api/ask-service.mjs";
import { createConversationService } from "../../src/api/conversation-service.mjs";
import { createInstanceTicketAuthenticator, loadConversationAuthConfig } from "../../src/api/instance-auth.mjs";
import { createManagementApi } from "../../src/api/server.mjs";
import { loadMcpConfig } from "../../src/mcp/config.mjs";
import { createAutoRuntime } from "./ask-fixture.mjs";
import { createVisionModelRegistry, createVisionStores } from "./vision-fixture.mjs";

export const example = { appId: "app-agt210", publicOrigin: "https://pi.example.test" };
const env = {
  CLOUD_AGENT_APP_ID: example.appId,
  CLOUD_AGENT_PUBLIC_ORIGIN: example.publicOrigin,
  CLOUD_AGENT_MCP_JWKS_URL: "https://id.example.test/jwks",
};
const conversationConfig = loadConversationAuthConfig(env);
const askConfig = loadMcpConfig(env);
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

// Each server has its own ephemeral issuer. No account sessions or network keys.
function issuer() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const header = { alg: "EdDSA", kid: "example", typ: "JWT" };
  const key = { ...publicKey.export({ format: "jwk" }), kid: header.kid, alg: header.alg, use: "sig" };
  async function jwks(url) {
    assert.equal(url, env.CLOUD_AGENT_MCP_JWKS_URL);
    return Response.json({ keys: [key] });
  }
  function token({ accountId = "acct_agt210", deviceId = "device-164", serviceId = "conversation" } = {}) {
    const config = serviceId === "ask" ? askConfig : conversationConfig;
    assert.equal(config.serviceId, serviceId);
    const iat = Math.floor(Date.now() / 1000);
    const claims = {
      iss: config.issuer, sub: accountId, device_id: deviceId, app_id: config.appId,
      service_id: serviceId, aud: config.resource, resource: config.resource,
      scope: [config.scope], iat, nbf: iat, exp: iat + 300,
    };
    const input = encode(header) + "." + encode(claims);
    const signature = sign(null, Buffer.from(input), privateKey).toString("base64url");
    return { token: input + "." + signature, expiresAt: new Date(claims.exp * 1000).toISOString() };
  }
  return { jwks, token };
}

export async function startMobileServer({ runtime = createAutoRuntime({ text: "山海" }) } = {}) {
  const { jwks, token } = issuer();
  const stateDir = await mkdtemp(join(tmpdir(), "cloud-pi-mobile-"));
  const cleanup = () => rm(stateDir, { recursive: true, force: true });
  try {
    const { askStore, ...stores } = createVisionStores({ stateDir, env, now: () => new Date() });
    const askService = createAskService({ store: askStore, runtime, quota: false });
    const conversation = createConversationService({
      ...stores, ask: askService, modelRegistry: createVisionModelRegistry(),
    });
    const api = createManagementApi({
      scheduler: { async listSchedules() { return []; } },
      host: "127.0.0.1", port: 0, env, askService, conversation,
      instanceAuth: createInstanceTicketAuthenticator({ config: conversationConfig, fetchImpl: jwks }),
      mcpFetch: jwks,
      logger: { info() {}, warn() {} },
    });
    const { url } = await api.start();
    return {
      origin: new URL(url).origin, token,
      async close() {
        try { await api.stop(); } finally { await cleanup(); }
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
