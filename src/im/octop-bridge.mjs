/**
 * Authenticated loopback bridge for inbound octop-gateway messages (AGT-133).
 *
 * This is intentionally a separate listener from the management API. The
 * octop-gateway sidecar binds only to loopback and POSTs each inbound private
 * message here after signing it with the shared local secret. The bridge never
 * exposes an IM-side account selector: the account is derived from the stored
 * binding index, so a message can only reach the account that owns that
 * external identity.
 *
 *   POST /v1/inbound          { platform, externalUserId, text } -> { text }
 *   POST /v1/channels/invalid { platform, externalUserId, reason } -> status
 *   GET  /v1/health
 *
 * The bridge is not reachable through the owner gateway and is never proxied
 * by Caddy. It stores and logs no message content or credentials.
 */
import { createServer } from "node:http";
import { verifyOctopRequest } from "./octop-client.mjs";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8794;
const DEFAULT_MAX_BODY = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

export const OCTOP_BRIDGE_ENV = Object.freeze({
  host: "CLOUD_AGENT_OCTOP_BRIDGE_HOST",
  port: "CLOUD_AGENT_OCTOP_BRIDGE_PORT",
  secret: "CLOUD_AGENT_OCTOP_BRIDGE_SECRET",
});

export class OctopBridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OctopBridgeError";
    this.code = code;
  }
}

function readBody(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBodyBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return reject(new OctopBridgeError("payload_too_large", "request body is too large"));
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function parseJson(body) {
  if (!body) return {};
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * @param {object} options
 * @param {object} options.runner createOctopBindingRunner() instance
 * @param {object} [options.bindings] binding service (channel invalidation)
 * @param {string} options.secret shared local HMAC secret
 * @param {string} [options.host] must be a literal loopback address
 * @param {number} [options.port] 0 asks the OS for an ephemeral port
 * @param {() => number} [options.now]
 * @param {number} [options.maxSkewMs]
 * @param {object} [options.logger]
 */
export function createOctopBridgeServer({
  runner,
  bindings = null,
  secret,
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  now = () => Date.now(),
  maxSkewMs = 300_000,
  maxBodyBytes = DEFAULT_MAX_BODY,
  logger = {},
} = {}) {
  if (!runner || typeof runner.runTurn !== "function") {
    throw new OctopBridgeError("invalid_config", "createOctopBridgeServer requires the octop binding runner");
  }
  if (typeof secret !== "string" || secret.length < 16) {
    throw new OctopBridgeError("invalid_config", "the octop bridge secret must be at least 16 characters");
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new OctopBridgeError("invalid_config", "the octop bridge must bind to a loopback address");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new OctopBridgeError("invalid_config", "the octop bridge port must be between 0 and 65535");
  }

  let server = null;
  let address = null;

  async function authorize(req, path, rawBody) {
    return verifyOctopRequest({
      secret,
      timestamp: req.headers["x-octop-timestamp"],
      method: req.method,
      path,
      body: rawBody,
      signature: req.headers["x-octop-signature"],
      now: now(),
      maxSkewMs,
    });
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    if (req.method === "GET" && path === "/v1/health") {
      return json(res, 200, { ok: true, data: { status: "ok" } });
    }

    let rawBody;
    try {
      rawBody = await readBody(req, maxBodyBytes);
    } catch (error) {
      return json(res, 413, { ok: false, error: { code: "payload_too_large" } });
    }
    if (!(await authorize(req, path, rawBody))) {
      return json(res, 401, { ok: false, error: { code: "unauthenticated" } });
    }
    const body = parseJson(rawBody);
    if (body === null) {
      return json(res, 400, { ok: false, error: { code: "invalid_request" } });
    }

    if (req.method === "POST" && path === "/v1/inbound") {
      const platform = text(body.platform);
      const externalUserId = text(body.externalUserId ?? body.external_user_id);
      const message = typeof body.text === "string" ? body.text : "";
      if (!platform || !externalUserId) {
        return json(res, 400, { ok: false, error: { code: "invalid_request" } });
      }
      try {
        const result = await runner.runTurn({ platform, externalUserId, text: message });
        return json(res, 200, {
          ok: true,
          data: {
            status: result.status,
            text: typeof result.text === "string" ? result.text : "",
          },
        });
      } catch (error) {
        logger.warn?.(`octop bridge: inbound failed (${error?.name ?? "Error"})`);
        return json(res, 500, { ok: false, error: { code: "internal_error" } });
      }
    }

    if (req.method === "POST" && path === "/v1/channels/invalid") {
      const platform = text(body.platform);
      const externalUserId = text(body.externalUserId ?? body.external_user_id);
      if (!platform || !externalUserId || !bindings || typeof bindings.markBindingInvalid !== "function") {
        return json(res, 400, { ok: false, error: { code: "invalid_request" } });
      }
      const binding = await bindings.resolveInbound({ platform, externalUserId });
      if (!binding) return json(res, 200, { ok: true, data: { invalidated: false } });
      await bindings.markBindingInvalid({
        accountId: binding.accountId,
        platform,
        reason: text(body.reason) || "credential_invalid",
      });
      return json(res, 200, { ok: true, data: { invalidated: true } });
    }

    return json(res, 404, { ok: false, error: { code: "not_found" } });
  }

  async function start() {
    if (server) throw new OctopBridgeError("already_started", "the octop bridge is already started");
    server = createServer((req, res) => {
      handle(req, res).catch((error) => {
        logger.warn?.(`octop bridge: request failed (${error?.name ?? "Error"})`);
        if (!res.headersSent) json(res, 500, { ok: false, error: { code: "internal_error" } });
        else res.destroy();
      });
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    const bound = server.address();
    address = {
      host: typeof bound === "object" && bound ? bound.address : host,
      port: typeof bound === "object" && bound ? bound.port : port,
      url: `http://${host.includes(":") ? `[${host}]` : host}:${typeof bound === "object" && bound ? bound.port : port}`,
    };
    logger.info?.(`octop bridge listening on ${address.host}:${address.port}`);
    return address;
  }

  async function stop() {
    if (!server) return;
    const closing = server;
    server = null;
    await new Promise((resolve) => closing.close(() => resolve()));
    address = null;
  }

  return {
    start,
    stop,
    get address() {
      return address;
    },
  };
}
