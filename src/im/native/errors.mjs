/**
 * Native IM transport errors (AGT-138).
 *
 * The three codes are the product-level failure categories the Web page and
 * the management API switch on. They are deliberately distinct so the UI can
 * tell "this deployment cannot do it" from "the network is down" from "the
 * platform refused the request"; a generic "service unavailable, try later"
 * message is never produced here.
 */
export const NATIVE_ERROR_CODES = Object.freeze({
  notConfigured: "not_configured",
  unreachable: "unreachable",
  upstreamRejected: "upstream_rejected",
});

const KNOWN_CODES = new Set(Object.values(NATIVE_ERROR_CODES));

export class NativeTransportError extends Error {
  constructor(code, message, summary = null) {
    super(message);
    this.name = "NativeTransportError";
    this.code = KNOWN_CODES.has(code) ? code : NATIVE_ERROR_CODES.upstreamRejected;
    this.summary = summary;
  }
}

/**
 * Collapse an arbitrary caught error into one of the three transport codes.
 * Unknown errors are treated as an upstream/platform rejection so a bug is not
 * silently reported as "unreachable".
 */
export function nativeErrorCode(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  return KNOWN_CODES.has(code) ? code : NATIVE_ERROR_CODES.upstreamRejected;
}

export function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

const MAX_SUMMARY_LENGTH = 160;
const URL_LIKE = /https?:\/\/[^\s]+/gi;
const LONG_TOKEN = /[A-Za-z0-9+/_=-]{24,}/g;

/** Short, non-secret summary safe to return to the Web client. */
export function sanitizeSummary(value) {
  const cleaned = text(value)
    .replace(URL_LIKE, "[redacted]")
    .replace(LONG_TOKEN, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned ? cleaned.slice(0, MAX_SUMMARY_LENGTH) : "";
}
