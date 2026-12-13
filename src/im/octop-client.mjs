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
  constructor(code, message, summary = null) {
    super(message);
    this.name = "OctopClientError";
    this.code = code;
    this.summary = summary;
  }
}

export function assertLoopbackBaseUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new OctopClientError("sidecar_not_configured", "CLOUD_AGENT_OCTOP_URL is not a valid URL");
  }
  if (url.protocol !== "http:") {
    throw new OctopClientError("sidecar_not_configured", "CLOUD_AGENT_OCTOP_URL must use http on loopback");
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new OctopClientError("sidecar_not_configured", "CLOUD_AGENT_OCTOP_URL must point at loopback");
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

/** Epoch seconds or milliseconds -> milliseconds; null when not a usable stamp. */
function epochMs(value) {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return String(Math.trunc(raw)).length > 10 ? raw : raw * 1_000;
}

export function verifyOctopRequest({ secret, timestamp, method, path, body, signature, now = Date.now(), maxSkewMs = 300_000 }) {
  if (typeof secret !== "string" || secret.length < 16) return false;
  if (!/^\d{1,16}$/.test(String(timestamp))) return false;
  // The sidecar stamps whole seconds (Python `time.time()`), while callers and
  // tests may still hand over millisecond epochs: normalise both sides.
  const atMs = epochMs(timestamp);
  const nowMs = epochMs(now);
  if (atMs === null || nowMs === null) return false;
  if (Math.abs(nowMs - atMs) > maxSkewMs) return false;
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

const MAX_SUMMARY_LENGTH = 160;
const LONG_TOKEN = /[A-Za-z0-9+/_=-]{24,}/g;
const URL_LIKE = /https?:\/\/[^\s]+/gi;
const IPV4_LIKE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g;
const LOCAL_HOST = /\blocalhost(?::\d+)?\b/gi;

/**
 * Reduce a sidecar / upstream error string to a short, non-secret summary.
 * URLs, loopback addresses and long token-like runs are redacted so a platform
 * message can be shown to the user without echoing a bot secret or an internal
 * address.
 */
export function sanitizeErrorSummary(value) {
  const cleaned = text(value)
    .replace(URL_LIKE, "[redacted]")
    .replace(IPV4_LIKE, "[redacted]")
    .replace(LOCAL_HOST, "[redacted]")
    .replace(LONG_TOKEN, "[redacted]");
  const collapsed = cleaned.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.slice(0, MAX_SUMMARY_LENGTH);
}

function extractErrorSummary(parsed) {
  if (!parsed || typeof parsed !== "object") return "";
  const error = parsed.error;
  if (typeof error === "string") return sanitizeErrorSummary(error);
  if (error && typeof error === "object") {
    const summary = error.message ?? error.detail ?? error.summary ?? error.code;
    return sanitizeErrorSummary(summary);
  }
  return sanitizeErrorSummary(parsed.message ?? parsed.detail);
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
  if (status === "success" && (!value.credentials || typeof value.credentials !== "object")) {
    return { platform, status: "failed", error: "invalid_credentials" };
  }
  // Credential field mapping lives with the binding store, so the client only
  // validates the envelope and passes the one-time payload through.
  const externalUserId = requiredString(value.externalUserId ?? value.external_user_id);
  const errorCode = requiredString(value.error ?? value.error_code);
  const errorSummary = sanitizeErrorSummary(
    value.errorMessage ?? value.error_message ?? value.message ?? value.detail ?? "",
  );
  return {
    platform,
    status,
    ...(errorCode ? { error: errorCode } : {}),
    ...(errorSummary ? { errorSummary } : {}),
    ...(value.credentials ? { credentials: value.credentials } : {}),
    ...(externalUserId ? { externalUserId } : {}),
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
    throw new OctopClientError("sidecar_not_configured", "CLOUD_AGENT_OCTOP_SECRET must be at least 16 characters");
  }
  if (typeof fetchImpl !== "function") {
    throw new OctopClientError("sidecar_not_configured", "a fetch implementation is required");
  }

  /**
   * The sidecar needs a moment to bind its loopback port after `systemctl
   * start` (measured ~2.4s on the 2C2G host). Poll the unsigned health route
   * before a signed request so a cold start is not reported as unreachable.
   */
  async function waitForReady({ waitMs = 8_000, intervalMs = 200 } = {}) {
    const deadline = now() + waitMs;
    let lastError = null;
    while (now() < deadline) {
      try {
        const response = await fetchImpl(new URL("/v1/health", base), {
          method: "GET",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(Math.min(2_000, waitMs)),
        });
        if (response.ok) return true;
        lastError = `sidecar_http_${response.status}`;
      } catch (error) {
        lastError = error?.name === "TimeoutError" ? "sidecar_timeout" : "connection_refused";
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    logger.warn?.(`octop: sidecar warm-up timed out (${lastError ?? "unknown"})`);
    return false;
  }

  async function call(method, path, payload) {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    // Signed in whole seconds: the sidecar rejects millisecond stamps as skewed.
    const timestamp = String(Math.floor(now() / 1000));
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
      throw new OctopClientError(
        "sidecar_unreachable",
        timedOut ? "the octop-gateway sidecar timed out" : "the octop-gateway sidecar is unreachable",
        timedOut ? "sidecar_timeout" : "connection_refused",
      );
    }
    if (!response.ok) {
      let summary = "";
      try {
        summary = extractErrorSummary(await response.json());
      } catch {
        // A non-JSON error body still maps to a local sidecar rejection.
      }
      logger.warn?.(`octop: sidecar ${method} ${path} -> ${response.status}`);
      throw new OctopClientError(
        "sidecar_rejected",
        "the octop-gateway sidecar rejected the request",
        summary || `sidecar_http_${response.status}`,
      );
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
    waitForReady,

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
