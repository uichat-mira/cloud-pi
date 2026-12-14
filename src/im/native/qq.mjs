/**
 * QQ native QR transport (AGT-138).
 *
 * QR login and bot credentials come from Tencent's official
 * `@tencent-connect/qqbot-connector` (`startQrConnect`). That package is
 * callback-driven, while the binding store polls a task; this adapter keeps a
 * small per-task session table and maps the connector callbacks onto the same
 * pending/scanned/success/expired/failed statuses the sidecar path used.
 *
 * Private-chat receive/send is not part of the connector package. The channel
 * runtime below loads the official `@tencent-connect/qqbot-nodejs` SDK lazily
 * and only exposes a start/stop + text reply surface to the account router.
 */
import {
  NATIVE_ERROR_CODES,
  NativeTransportError,
  sanitizeSummary,
  text,
} from "./errors.mjs";

const DEFAULT_QR_TIMEOUT_MS = 20_000;
const DEFAULT_QR_TTL_MS = 5 * 60_000;
const TASK_PREFIX = "qqqr_";
const SOURCE = "cloud-pi";

let cachedStartQrConnect = null;
let cachedQqBot = null;

async function defaultStartQrConnect() {
  if (cachedStartQrConnect) return cachedStartQrConnect;
  let mod;
  try {
    mod = await import("@tencent-connect/qqbot-connector");
  } catch {
    throw new NativeTransportError(
      NATIVE_ERROR_CODES.notConfigured,
      "the QQ connector package is not installed",
      "qq_connector_missing",
    );
  }
  if (typeof mod?.startQrConnect !== "function") {
    throw new NativeTransportError(
      NATIVE_ERROR_CODES.notConfigured,
      "the QQ connector does not export startQrConnect",
      "qq_connector_invalid",
    );
  }
  cachedStartQrConnect = mod.startQrConnect;
  return cachedStartQrConnect;
}

/** Lazily resolve the official QQ messaging SDK constructor. */
export async function loadQqBotClass() {
  if (cachedQqBot) return cachedQqBot;
  let mod;
  try {
    mod = await import("@tencent-connect/qqbot-nodejs");
  } catch {
    throw new NativeTransportError(
      NATIVE_ERROR_CODES.notConfigured,
      "the QQ messaging SDK is not installed",
      "qq_sdk_missing",
    );
  }
  if (typeof mod?.QQBot !== "function") {
    throw new NativeTransportError(
      NATIVE_ERROR_CODES.notConfigured,
      "the QQ messaging SDK does not export QQBot",
      "qq_sdk_invalid",
    );
  }
  cachedQqBot = mod.QQBot;
  return cachedQqBot;
}

/**
 * @param {object} options
 * @param {Function} [options.startQrConnect] injected connector for tests
 * @param {() => number} [options.now]
 * @param {number} [options.qrTtlMs]
 * @param {number} [options.qrTimeoutMs]
 * @param {string} [options.source]
 * @param {object} [options.logger]
 */
export function createQqQrTransport({
  startQrConnect = null,
  now = () => Date.now(),
  qrTtlMs = DEFAULT_QR_TTL_MS,
  qrTimeoutMs = DEFAULT_QR_TIMEOUT_MS,
  source = SOURCE,
  logger = {},
} = {}) {
  const sessions = new Map();
  let sequence = 0;
  let stopAll = null;

  async function resolveStart() {
    if (typeof startQrConnect === "function") return startQrConnect;
    return await defaultStartQrConnect();
  }

  function cleanup(taskId) {
    const session = sessions.get(taskId);
    if (!session) return;
    try {
      session.stop?.();
    } catch {
      // A failed dispose must not mask the QR result.
    }
  }

  return {
    platform: "qq",
    assertConfigured() {
      // The dependency is resolved lazily; the management layer treats a
      // missing package as not_configured at request time.
    },
    async fetchQrCode(platform) {
      if (platform !== "qq") {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.upstreamRejected,
          "the QQ transport only supports the qq platform",
          "unsupported_platform",
        );
      }
      const start = await resolveStart();
      // Drop terminal sessions that are already past their TTL so a long-lived
      // process does not accumulate one record per QR attempt.
      for (const [id, value] of sessions) {
        if (value.status !== "pending" && value.status !== "scanned" && value.expiresAt + 60_000 < now()) {
          sessions.delete(id);
        }
      }
      const taskId = `${TASK_PREFIX}${now()}_${++sequence}`;
      const controller = new AbortController();
      const session = {
        taskId,
        status: "pending",
        qrcodeUrl: null,
        credentials: null,
        externalUserId: null,
        error: null,
        errorSummary: null,
        expiresAt: now() + qrTtlMs,
        stop: null,
        controller,
      };
      sessions.set(taskId, session);

      await new Promise((resolve, reject) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
        };
        const timer = setTimeout(() => {
          if (session.qrcodeUrl) return;
          surfaceFailure(
            new NativeTransportError(
              NATIVE_ERROR_CODES.unreachable,
              "the QQ connector did not produce a QR code in time",
              "qr_timeout",
            ),
          );
        }, qrTimeoutMs);

        function surfaceFailure(error) {
          session.status = "failed";
          session.error = error?.code ?? NATIVE_ERROR_CODES.upstreamRejected;
          session.errorSummary = sanitizeSummary(error?.summary ?? error?.message);
          finish();
          cleanup(taskId);
          reject(
            error instanceof NativeTransportError
              ? error
              : new NativeTransportError(
                  NATIVE_ERROR_CODES.upstreamRejected,
                  "the QQ connector failed to create a QR code",
                  sanitizeSummary(error?.message),
                ),
          );
        }

        let stop;
        try {
          stop = start(
            {
              onQrDisplayed(url) {
                const value = text(url);
                if (!value || session.status === "failed") return;
                session.qrcodeUrl = value;
                session.expiresAt = now() + qrTtlMs;
                finish();
                resolve();
              },
              onQrExpired() {
                if (session.status === "success") return;
                session.status = "expired";
                cleanup(taskId);
              },
              onSuccess(credentials) {
                const first = Array.isArray(credentials) ? credentials[0] : null;
                const appId = text(first?.appId);
                const appSecret = text(first?.appSecret);
                const userOpenId = text(first?.userOpenid);
                if (!appId || !appSecret || !userOpenId) {
                  session.status = "failed";
                  session.error = "invalid_credentials";
                  session.errorSummary = null;
                  cleanup(taskId);
                  return;
                }
                session.status = "success";
                session.externalUserId = userOpenId;
                session.credentials = {
                  app_id: appId,
                  app_secret: appSecret,
                  user_openid: userOpenId,
                };
                cleanup(taskId);
              },
              onFailure(error) {
                if (session.status === "success") return;
                if (!session.qrcodeUrl) {
                  surfaceFailure(error);
                  return;
                }
                session.status = "failed";
                session.error = NATIVE_ERROR_CODES.upstreamRejected;
                session.errorSummary = sanitizeSummary(error?.message ?? "qq_connect_failed");
                cleanup(taskId);
              },
            },
            { displayQrCodeToConsole: false, source, signal: controller.signal },
          );
        } catch (error) {
          surfaceFailure(error);
          return;
        }
        session.stop = typeof stop === "function" ? stop : null;
        stopAll = () => {
          for (const [id, value] of sessions) {
            try {
              value.stop?.();
            } catch {
              // ignore
            }
            sessions.delete(id);
          }
        };
      });

      return {
        platform,
        taskId,
        qrcodeUrl: session.qrcodeUrl,
        qrcodeImageUrl: null,
      };
    },
    async pollQr(platform, taskId) {
      if (platform !== "qq") {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.upstreamRejected,
          "the QQ transport only supports the qq platform",
          "unsupported_platform",
        );
      }
      const session = sessions.get(taskId);
      if (!session) {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.upstreamRejected,
          "this QQ QR task is not known to this process",
          "qr_task_not_found",
        );
      }
      if (session.status === "success") {
        return {
          platform,
          status: "success",
          externalUserId: session.externalUserId,
          credentials: session.credentials,
        };
      }
      if (session.status === "failed") {
        return {
          platform,
          status: "failed",
          error: session.error ?? NATIVE_ERROR_CODES.upstreamRejected,
          ...(session.errorSummary ? { errorSummary: session.errorSummary } : {}),
        };
      }
      if (session.status === "expired" || now() >= session.expiresAt) {
        session.status = "expired";
        cleanup(taskId);
        return { platform, status: "expired" };
      }
      return { platform, status: session.status === "scanned" ? "scanned" : "pending" };
    },
    async disconnect() {
      stopAll?.();
      sessions.clear();
      return { disconnected: true };
    },
    // Diagnostic only; never exposed through the management API.
    get sessionCount() {
      return sessions.size;
    },
  };
}
