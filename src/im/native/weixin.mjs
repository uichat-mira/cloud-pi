/**
 * WeChat (iLink) native transport (AGT-138).
 *
 * The QR login and the private-message channel use only the documented iLink
 * bot endpoints on the single allowed host `ilinkai.weixin.qq.com`. Every
 * request target (including a server-suggested redirect/base URL) is checked
 * against that host before a request is issued, so a compromised or malformed
 * upstream response cannot turn this client into an SSRF primitive.
 *
 * Endpoint and payload shapes are intentionally concentrated in this file;
 * the rest of the runtime only sees the shared QR transport interface and a
 * tiny text send/receive surface.
 */
import { randomBytes } from "node:crypto";

import {
  NATIVE_ERROR_CODES,
  NativeTransportError,
  nativeErrorCode,
  sanitizeSummary,
  text,
} from "./errors.mjs";

export const WEIXIN_ILINK_HOST = "ilinkai.weixin.qq.com";
export const WEIXIN_DEFAULT_BASE_URL = `https://${WEIXIN_ILINK_HOST}/`;

const ILINK_APP_ID = "bot";
const ILINK_CLIENT_VERSION = "131329";
const CHANNEL_VERSION = "2.1.1";
const DEFAULT_TIMEOUT_MS = 20_000;

const MESSAGE_ITEM_TEXT = 1;
const MESSAGE_TYPE_BOT = 2;
const MESSAGE_STATE_FINISH = 2;

function randomWechatUin() {
  const value = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(value), "utf8").toString("base64");
}

/**
 * Resolve and validate an iLink base URL against the fixed host allowlist.
 * `source: "credential"` is used for a server-returned value, where a
 * different host is an upstream rejection rather than a local misconfiguration.
 */
export function assertWeixinBaseUrl(raw, { source = "config" } = {}) {
  const code =
    source === "credential" ? NATIVE_ERROR_CODES.upstreamRejected : NATIVE_ERROR_CODES.notConfigured;
  let url;
  try {
    url = new URL(text(raw) || WEIXIN_DEFAULT_BASE_URL);
  } catch {
    throw new NativeTransportError(code, "the WeChat iLink base URL is invalid", "invalid_base_url");
  }
  if (url.protocol !== "https:") {
    throw new NativeTransportError(code, "the WeChat iLink base URL must use https", "invalid_base_url");
  }
  if (url.hostname !== WEIXIN_ILINK_HOST || url.port) {
    throw new NativeTransportError(
      code,
      `the WeChat iLink base URL must point at ${WEIXIN_ILINK_HOST}`,
      "host_not_allowed",
    );
  }
  if (url.username || url.password) {
    throw new NativeTransportError(code, "the WeChat iLink base URL must not contain credentials", "invalid_base_url");
  }
  return new URL(WEIXIN_DEFAULT_BASE_URL);
}

function combineSignals(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([timeout, signal]);
  return timeout;
}

/**
 * @param {object} options
 * @param {string} [options.baseUrl] iLink base URL (validated host allowlist)
 * @param {string} [options.token] bot token for authenticated message calls
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {object} [options.logger]
 */
export function createWeixinIlinkClient({
  baseUrl = WEIXIN_DEFAULT_BASE_URL,
  token = "",
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  logger = {},
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new NativeTransportError(
      NATIVE_ERROR_CODES.notConfigured,
      "a fetch implementation is required for the WeChat iLink transport",
      "fetch_unavailable",
    );
  }
  const base = assertWeixinBaseUrl(baseUrl);

  async function request(endpoint, { method = "GET", query, body, auth = true, signal } = {}) {
    const url = new URL(endpoint, base);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    const headers = {
      accept: "application/json",
      "iLink-App-Id": ILINK_APP_ID,
      "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
    };
    if (auth) {
      headers.AuthorizationType = "ilink_bot_token";
      headers["X-WECHAT-UIN"] = randomWechatUin();
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    const init = { method, headers, signal: combineSignals(timeoutMs, signal) };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await fetchImpl(url, init);
    } catch (error) {
      if (signal?.aborted) throw error;
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      logger.warn?.(`native: weixin ${endpoint} ${timedOut ? "timeout" : "unreachable"}`);
      throw new NativeTransportError(
        NATIVE_ERROR_CODES.unreachable,
        "the WeChat iLink service is unreachable",
        timedOut ? "timeout" : "connection_failed",
      );
    }
    if (!response.ok) {
      logger.warn?.(`native: weixin ${endpoint} -> ${response.status}`);
      throw new NativeTransportError(
        NATIVE_ERROR_CODES.upstreamRejected,
        "the WeChat iLink service rejected the request",
        `http_${response.status}`,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new NativeTransportError(
        NATIVE_ERROR_CODES.upstreamRejected,
        "the WeChat iLink service returned invalid JSON",
        "invalid_json",
      );
    }
  }

  return {
    baseUrl: base.origin,
    async getBotQrcode() {
      return await request("ilink/bot/get_bot_qrcode", { query: { bot_type: "3" }, auth: false });
    },
    async getQrcodeStatus(qrcode) {
      return await request("ilink/bot/get_qrcode_status", { query: { qrcode }, auth: false });
    },
    async getUpdates({ getUpdatesBuf = "", signal } = {}) {
      return await request("ilink/bot/getupdates", {
        method: "POST",
        signal,
        body: {
          ...(getUpdatesBuf ? { get_updates_buf: getUpdatesBuf } : {}),
          base_info: { channel_version: CHANNEL_VERSION },
        },
      });
    },
    async sendText({ toUserId, contextToken, text: messageText, signal } = {}) {
      if (!text(toUserId) || !text(messageText)) {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.upstreamRejected,
          "a WeChat reply requires a recipient and text",
          "invalid_message",
        );
      }
      return await request("ilink/bot/sendmessage", {
        method: "POST",
        signal,
        body: {
          msg: {
            to_user_id: text(toUserId),
            client_id: `cloud-pi-${randomBytes(8).toString("hex")}`,
            message_type: MESSAGE_TYPE_BOT,
            message_state: MESSAGE_STATE_FINISH,
            context_token: text(contextToken),
            item_list: [{ type: MESSAGE_ITEM_TEXT, text_item: { text: messageText } }],
          },
          base_info: { channel_version: CHANNEL_VERSION },
        },
      }).then((response) => {
        if (response && (response.ret || response.errcode)) {
          throw new NativeTransportError(
            NATIVE_ERROR_CODES.upstreamRejected,
            "the WeChat iLink service rejected the reply",
            sanitizeSummary(`sendmessage:${response.errcode ?? response.ret}`),
          );
        }
        return response;
      });
    },
  };
}

/**
 * Map one iLink QR status response into the shared QR session statuses.
 * `scaned_but_redirect` is only accepted when it keeps the fixed host.
 */
export function normalizeWeixinQrStatus(response, { now = () => Date.now() } = {}) {
  const status = text(response?.status).toLowerCase();
  switch (status) {
    case "wait":
      return { status: "pending" };
    case "scaned":
      return { status: "scanned", scannedAt: new Date(now()).toISOString() };
    case "expired":
      return { status: "expired" };
    case "scaned_but_redirect": {
      const host = text(response?.redirect_host).toLowerCase();
      if (host && host !== WEIXIN_ILINK_HOST) {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.upstreamRejected,
          "the WeChat iLink service asked to redirect to a non-allowed host",
          "redirect_host_not_allowed",
        );
      }
      return { status: "scanned", scannedAt: new Date(now()).toISOString() };
    }
    case "confirmed": {
      const accountId = text(response?.ilink_bot_id);
      const botToken = text(response?.bot_token);
      const baseUrl = text(response?.baseurl) || WEIXIN_DEFAULT_BASE_URL;
      const userId = text(response?.ilink_user_id);
      if (!accountId || !botToken) {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.upstreamRejected,
          "the WeChat iLink confirmation was missing bot credentials",
          "invalid_credentials",
        );
      }
      // The server may return a region-specific host. It must still be the one
      // allowlisted host, otherwise the stored credential could point anywhere.
      assertWeixinBaseUrl(baseUrl, { source: "credential" });
      return {
        status: "success",
        externalUserId: userId || accountId,
        credentials: {
          account_id: accountId,
          bot_token: botToken,
          base_url: baseUrl,
          user_id: userId || accountId,
        },
      };
    }
    default:
      return {
        status: "failed",
        error: NATIVE_ERROR_CODES.upstreamRejected,
        errorSummary: sanitizeSummary(`unknown_status:${status || "empty"}`),
      };
  }
}

/**
 * Shared QR transport interface for the binding store. The binding store only
 * sees `fetchQrCode` / `pollQr`; all iLink protocol detail stays here.
 */
export function createWeixinQrTransport({
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => Date.now(),
  logger = {},
} = {}) {
  const configuredBase = text(env?.CLOUD_AGENT_WEIXIN_BASE_URL) || WEIXIN_DEFAULT_BASE_URL;

  function client() {
    return createWeixinIlinkClient({ baseUrl: configuredBase, fetchImpl, timeoutMs, logger });
  }

  return {
    platform: "wechat",
    assertConfigured() {
      assertWeixinBaseUrl(configuredBase);
    },
    async fetchQrCode(platform) {
      if (platform !== "wechat") {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.upstreamRejected,
          "the WeChat transport only supports the wechat platform",
          "unsupported_platform",
        );
      }
      try {
        const response = await client().getBotQrcode();
        const qrcode = text(response?.qrcode);
        const qrcodeUrl = text(response?.qrcode_img_content);
        if (!qrcode || !qrcodeUrl) {
          throw new NativeTransportError(
            NATIVE_ERROR_CODES.upstreamRejected,
            "the WeChat iLink service returned an incomplete QR response",
            "invalid_response",
          );
        }
        return { platform, taskId: qrcode, qrcodeUrl, qrcodeImageUrl: null };
      } catch (error) {
        throw asTransportError(error);
      }
    },
    async pollQr(platform, taskId) {
      if (platform !== "wechat" || !text(taskId)) {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.upstreamRejected,
          "a WeChat QR task id is required",
          "invalid_task",
        );
      }
      try {
        const response = await client().getQrcodeStatus(taskId);
        return normalizeWeixinQrStatus(response, { now });
      } catch (error) {
        throw asTransportError(error);
      }
    },
    async disconnect() {
      return { disconnected: true };
    },
  };
}

function asTransportError(error) {
  if (error instanceof NativeTransportError) return error;
  return new NativeTransportError(
    nativeErrorCode(error),
    "the WeChat iLink request failed",
    sanitizeSummary(error?.message),
  );
}
