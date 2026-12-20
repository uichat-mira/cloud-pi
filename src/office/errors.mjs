/**
 * Office document errors (AGT-151).
 *
 * Messages are user/model readable and never contain host paths or raw document
 * bytes. Callers map these codes onto Pi tool failures or API errors.
 */
export const OFFICE_ERROR = Object.freeze({
  UNSUPPORTED_TYPE: "unsupported_type",
  UNSUPPORTED_FORMAT: "unsupported_format",
  INVALID_FILE: "invalid_file",
  CORRUPT: "corrupt",
  ENCRYPTED: "encrypted",
  TOO_LARGE: "too_large",
  LIMIT_EXCEEDED: "limit_exceeded",
  INVALID_ARGUMENT: "invalid_argument",
  NOT_FOUND: "not_found",
  PARSE_ERROR: "parse_error",
  GENERATION_FAILED: "generation_failed",
});

export class OfficeError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "OfficeError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function mapOfficeError(error, { code = OFFICE_ERROR.GENERATION_FAILED, message = "office operation failed" } = {}) {
  if (error instanceof OfficeError) return error;
  const name = String(error?.name ?? "");
  const raw = String(error?.message ?? "");
  if (/encrypt|password/i.test(name) || /encrypted|password|decrypt/i.test(raw)) {
    return new OfficeError(OFFICE_ERROR.ENCRYPTED, "document is encrypted or password-protected");
  }
  if (/zip|central directory|end of central|invalid|corrupt|unexpected end|malformed/i.test(raw)) {
    return new OfficeError(OFFICE_ERROR.CORRUPT, "document is corrupt or not a valid Office file");
  }
  return new OfficeError(code, message);
}
