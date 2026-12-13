/**
 * Minimal, bounded multipart/form-data parser for one file upload (AGT-127).
 *
 * Node exposes no framework-level multipart parser; this module deliberately
 * handles only the shape the attachment endpoint needs: a `multipart/form-data`
 * body split into parts with simple header lines. It returns every part, and the
 * caller decides which one is the file. It never interprets part bytes as text.
 */

const HEADER_END = Buffer.from("\r\n\r\n");
const MAX_BOUNDARY_CHARS = 200;

export const MULTIPART_ERROR = Object.freeze({
  UNSUPPORTED: "unsupported_multipart",
  MALFORMED: "malformed_multipart",
});

export class MultipartError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MultipartError";
    this.code = code;
  }
}

function boundaryOf(contentType) {
  if (typeof contentType !== "string") return null;
  const [mediaType, ...parameters] = contentType.split(";");
  if (mediaType.trim().toLowerCase() !== "multipart/form-data") return null;
  for (const parameter of parameters) {
    const index = parameter.indexOf("=");
    if (index === -1) continue;
    const key = parameter.slice(0, index).trim().toLowerCase();
    if (key !== "boundary") continue;
    let value = parameter.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (value.length === 0 || value.length > MAX_BOUNDARY_CHARS) return null;
    return value;
  }
  return null;
}

function parseParameter(value, name) {
  const pattern = new RegExp(`${name}="([^"]*)"`, "i");
  const match = pattern.exec(value);
  return match ? match[1] : null;
}

function parseHeaders(raw) {
  const headers = {};
  for (const line of raw.split("\r\n")) {
    if (!line) continue;
    const index = line.indexOf(":");
    if (index === -1) continue;
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
  }
  return headers;
}

function parsePart(buffer) {
  const headerEnd = buffer.indexOf(HEADER_END);
  if (headerEnd === -1) throw new MultipartError(MULTIPART_ERROR.MALFORMED, "multipart part has no headers");
  const headers = parseHeaders(buffer.subarray(0, headerEnd).toString("latin1"));
  const disposition = headers["content-disposition"] ?? "";
  return {
    name: parseParameter(disposition, "name"),
    filename: parseParameter(disposition, "filename"),
    contentType: headers["content-type"] ? headers["content-type"].split(";")[0].trim().toLowerCase() : null,
    data: buffer.subarray(headerEnd + HEADER_END.length),
  };
}

/**
 * @param {string} contentType request `Content-Type`
 * @param {Buffer} body raw request body
 * @returns {Array<{name:string|null, filename:string|null, contentType:string|null, data:Buffer}>}
 */
export function parseMultipart(contentType, body) {
  if (!Buffer.isBuffer(body)) throw new MultipartError(MULTIPART_ERROR.MALFORMED, "multipart body must be bytes");
  const boundary = boundaryOf(contentType);
  if (!boundary) throw new MultipartError(MULTIPART_ERROR.UNSUPPORTED, "request must be multipart/form-data");

  const delimiter = Buffer.from(`--${boundary}`);
  const parts = [];
  let cursor = body.indexOf(delimiter);
  if (cursor === -1) throw new MultipartError(MULTIPART_ERROR.MALFORMED, "multipart boundary not found");

  while (cursor !== -1) {
    let start = cursor + delimiter.length;
    // Closing delimiter: `--boundary--`.
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break;
    if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
    else throw new MultipartError(MULTIPART_ERROR.MALFORMED, "malformed multipart boundary line");

    const next = body.indexOf(delimiter, start);
    if (next === -1) throw new MultipartError(MULTIPART_ERROR.MALFORMED, "unterminated multipart body");
    let end = next;
    if (body[end - 2] === 0x0d && body[end - 1] === 0x0a) end -= 2;
    if (end >= start) parts.push(parsePart(body.subarray(start, end)));
    cursor = next;
  }
  if (parts.length === 0) throw new MultipartError(MULTIPART_ERROR.MALFORMED, "multipart body has no parts");
  return parts;
}
