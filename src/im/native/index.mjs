/**
 * Native IM transport selector (AGT-138).
 *
 * `bindings.mjs` only needs the sidecar-style QR interface
 * (`fetchQrCode`/`pollQr`/`disconnect`). This module composes the QQ connector
 * adapter and the iLink HTTP client into one transport and validates the
 * configured transport name. The Python octop sidecar remains selectable and
 * is not removed.
 */
import { NATIVE_ERROR_CODES, NativeTransportError, text } from "./errors.mjs";
import { createQqQrTransport } from "./qq.mjs";
import { createWeixinQrTransport } from "./weixin.mjs";

export { loadQqBotClass } from "./qq.mjs";
export { createWeixinIlinkClient, assertWeixinBaseUrl, WEIXIN_ILINK_HOST } from "./weixin.mjs";

export const IM_TRANSPORT_ENV = "CLOUD_AGENT_IM_TRANSPORT";
export const IM_TRANSPORTS = Object.freeze(["native", "octop"]);
export const DEFAULT_IM_TRANSPORT = "native";

export function normalizeImTransport(raw) {
  const value = text(raw).toLowerCase();
  if (!value) return DEFAULT_IM_TRANSPORT;
  if (!IM_TRANSPORTS.includes(value)) {
    throw new NativeTransportError(
      NATIVE_ERROR_CODES.notConfigured,
      `${IM_TRANSPORT_ENV} must be one of: ${IM_TRANSPORTS.join(", ")}`,
      "invalid_transport",
    );
  }
  return value;
}

/**
 * @param {object} [options]
 * @param {Record<string,string|undefined>} [options.env]
 * @param {Function} [options.qqStartQrConnect] injected QQ connector (tests)
 * @param {typeof fetch} [options.fetchImpl]
 * @param {() => number} [options.now]
 * @param {object} [options.logger]
 */
export function createNativeImTransport({
  env = process.env,
  qqStartQrConnect = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  qqQrTimeoutMs,
  weixinTimeoutMs,
  logger = {},
} = {}) {
  const qq = createQqQrTransport({
    startQrConnect: qqStartQrConnect,
    now,
    qrTimeoutMs: qqQrTimeoutMs,
    logger,
  });
  const weixin = createWeixinQrTransport({ env, fetchImpl, now, timeoutMs: weixinTimeoutMs, logger });

  const byPlatform = { qq, wechat: weixin };

  return {
    mode: "native",
    assertConfigured(platform) {
      const transport = byPlatform[platform];
      if (!transport) {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.notConfigured,
          `no native transport for ${platform}`,
          "unsupported_platform",
        );
      }
      transport.assertConfigured?.();
    },
    async fetchQrCode(platform) {
      const transport = byPlatform[platform];
      if (!transport) {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.notConfigured,
          `no native transport for ${platform}`,
          "unsupported_platform",
        );
      }
      return await transport.fetchQrCode(platform);
    },
    async pollQr(platform, taskId) {
      const transport = byPlatform[platform];
      if (!transport) {
        throw new NativeTransportError(
          NATIVE_ERROR_CODES.notConfigured,
          `no native transport for ${platform}`,
          "unsupported_platform",
        );
      }
      return await transport.pollQr(platform, taskId);
    },
    async disconnect(platform) {
      const transport = byPlatform[platform];
      if (!transport) return { disconnected: true };
      return await transport.disconnect(platform);
    },
  };
}
