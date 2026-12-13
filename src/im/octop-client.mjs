/**
 * Loopback HTTP client for the Python octop-gateway sidecar (AGT-133).
 *
 * The sidecar is the only process that speaks an IM protocol. This client only
 * issues a small, signed control-plane request set:
 *
 *   POST /v1/qr/<kind>            create a QQ / WeChat QR binding task
 *   POST /v1/qr/<kind>/poll       poll a task (returns credentials once)
 *   POST /v1/channels/disconnect  stop and forget one bound bot channel
 *   GET  /v1/health               readiness probe
 *
 * Every request is HMAC-SHA256 signed over `timestamp\nmethod\npath\nbody`
 * with a shared local secret. The client refuses any non-loopback base URL, so
 * a misconfiguration can never turn this into a public egress path. Response
 * bodies are never logged and are not surfaced in thrown errors because a
 * successful poll contains bot credentials.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const OCTOP_CLIENT_ENV = Object.freeze({
  url: "CLOUD_AGENT_OCTOP_URL",
  secret: "CLOUD_AGENT_OCTOP_SECRET",
});

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const DEFAULT_TIMEOUT_MS = 10_000;
const SIDECAR_KIND = Object.freeze({ qq: "qq", wechat: "weixin" });

export class OctopClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OctopClientError";
    this.code = code;
  }
}

export function assertLoopbackBaseUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new OctopClientError("sidecar_unavailable", "CLOUD_AGENT_OCTOP_URL is not a valid URL");
  }
  if (url.protocol !== "http:") {
    throw new OctopClientError("sidecar_unavailable", "CLOUD_AGENT_OCTOP_URL must use http on loopback");
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new OctopClientError("sidecar_unavailable", "CLOUD_AGENT_OCTOP_URL must point at loopback");
  }
  return url;
}

function sidecarKind(platform) {
  const kind = SIDECAR_KIND[platform];
  if (!kind) throw new OctopClientError("unsupported_platform", `unsupported QR platform: ${platform}`);
  return kind;
}

export function signOctopRequest({ secret, timestamp, method, path, body = "" }) {
  return createHmac("sha256", secret)
    .update(`${timestamp}\n${String(method).toUpperCase()}\n${path}\n${body}`)
    .digest("hex");
}

export function verifyOctopRequest({ secret, timestamp, method, path, body, signature, now = Date.now(), maxSkewMs = 300_000 }) {
  if (typeof secret !== "string" || secret.length < 16) return false;
  if (!/^\d{1,16}$/.test(String(timestamp))) return false;
  const at = Number(timestamp);
  if (!Number.isFinite(at) || Math.abs(now - at) > maxSkewMs) return false;
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = signOctopRequest({ secret, timestamp, method, path, body: body ?? "" });
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(signature, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function requiredString(value) {
  const cleaned = text(value);
  return cleaned || null;
}

function normalizeQrCode(platform, value) {
  if (!value || typeof value !== "object") {
    throw new OctopClientError("invalid_response", "the octop-gateway sidecar returned an invalid QR response");
  }
  const taskId = requiredString(value.taskId ?? value.task_id);
  const qrcodeUrl = requiredString(value.qrcodeUrl ?? value.qrcode_url);
  if (!taskId || !qrcodeUrl) {
    throw new OctopClientError("invalid_response", "the octop-gateway sidecar returned an incomplete QR response");
  }
  return {
    platform,
    taskId,
    qrcodeUrl,
    qrcodeImageUrl: requiredString(value.qrcodeImageUrl ?? value.qrcode_image_url),
  };
}

function normalizePollResult(platform, value) {
  if (!value || typeof value !== "object") {
    throw new OctopClientError("invalid_response", "the octop-gateway sidecar returned an invalid poll response");
  }
  const status = text(value.status).toLowerCase();
  if (!["pending", "scanned", "success", "expired", "failed"].includes(status)) {
    throw new OctopClientError("invalid_response", "the octop-gateway sidecar returned an unknown poll status");
  }
  if (status !== "success") {
    return { platform, status, ...(value.error ? { error: String(value.error) } : {}) };
  }
  const credentials = value.credentials;
  if (!credentials || typeof credentials !== "object") {
    return { platform, status: "failed", error: "invalid_credentials" };
  }
  const platformUserId =
    platform === "qq"
      ? requiredString(credentials.userOpenId ?? credentials.user_openid)
      : requiredString(credentials.userId ?? credentials.user_id);
  const externalUserId =
    requiredString(credentials.externalUserId ?? credentials.external_user_id) ?? platformUserId ?? undefined;
  if (platform === "qq") {
    return {
      platform,
      status,
      externalUserId,
      credentials: {
        appId: requiredString(credentials.appId ?? credentials.app_id),
        appSecret: requiredString(credentials.appSecret ?? credentials.app_secret),
        userOpenId: requiredString(credentials.userOpenId ?? credentials.user_openid) ?? externalUserId,
      },
    };
  }
  return {
    platform,
    status,
    externalUserId,
    credentials: {
      accountId: requiredString(credentials.accountId ?? credentials.account_id),
      botToken: requiredString(credentials.botToken ?? credentials.bot_token),
      baseUrl: requiredString(credentials.baseUrl ?? credentials.base_url),
      userId: requiredString(credentials.userId ?? credentials.user_id) ?? externalUserId,
    },
  };
}

/**
 * @param {object} options
 * @param {string} options.baseUrl loopback sidecar base URL
 * @param {string} options.secret shared local HMAC secret
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {number} [options.timeoutMs]
 * @param {object} [options.logger] content-free diagnostic sink
 */
export function createOctopClient({
  baseUrl,
  secret,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  logger = {},
} = {}) {
  const base = assertLoopbackBaseUrl(baseUrl);
  if (typeof secret !== "string" || secret.length < 16) {
    throw new OctopClientError("sidecar_unavailable", "CLOUD_AGENT_OCTOP_SECRET must be at least 16 characters");
  }
  if (typeof fetchImpl !== "function") {
    throw new OctopClientError("sidecar_unavailable", "a fetch implementation is required");
  }

  async function call(method, path, payload) {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const timestamp = String(now());
    const signature = signOctopRequest({ secret, timestamp, method, path, body });
    const headers = {
      accept: "application/json",
      "x-octop-timestamp": timestamp,
      "x-octop-signature": signature,
    };
    if (payload !== undefined) headers["content-type"] = "application/json";

    let response;
    try {
      response = await fetchImpl(new URL(path, base), {
        method,
        headers,
        body: payload === undefined ? undefined : body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      logger.warn?.(`octop: sidecar ${method} ${path} ${timedOut ? "timeout" : "unreachable"}`);
      throw new OctopClientError(timedOut ? "sidecar_timeout" : "sidecar_unavailable", "the octop-gateway sidecar is unreachable");
    }
    if (!response.ok) {
      logger.warn?.(`octop: sidecar ${method} ${path} -> ${response.status}`);
      throw new OctopClientError("sidecar_error", "the octop-gateway sidecar rejected the request");
    }
    let parsed;
    try {
      parsed = await response.json();
    } catch {
      throw new OctopClientError("invalid_response", "the octop-gateway sidecar returned invalid JSON");
    }
    if (parsed && typeof parsed === "object" && parsed.ok === true && "data" in parsed) return parsed.data;
    return parsed;
  }

  return {
    baseUrl: base.origin,
    async health() {
      return await call("GET", "/v1/health");
    },
    async fetchQrCode(platform) {
      const kind = sidecarKind(platform);
      return normalizeQrCode(platform, await call("POST", `/v1/qr/${kind}`, {}));
    },
    async pollQr(platform, taskId) {
      const kind = sidecarKind(platform);
      return normalizePollResult(platform, await call("POST", `/v1/qr/${kind}/poll`, { taskId }));
    },
    async disconnect(platform, { accountId, bindingId, externalUserId } = {}) {
      const kind = sidecarKind(platform);
      return await call("POST", "/v1/channels/disconnect", {
        platform: kind,
        accountId: accountId ?? "",
        bindingId: bindingId ?? "",
        externalUserId: externalUserId ?? "",
      });
    },
  };
}
