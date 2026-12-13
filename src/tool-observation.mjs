/**
 * Privacy-safe tool step summaries for run observers.
 *
 * The Ask SSE `tool` event may be shown to a user while a run is in flight. The
 * event therefore carries only a tool name and a summary derived from domain
 * level information or hit counts — never the search query, the full URL path,
 * page text, tool arguments or credentials.
 *
 * Summaries are intentionally tool-agnostic: they key off the shape of a tool
 * input/details record instead of naming individual tools, so a new research
 * tool cannot accidentally leak raw arguments by being added later.
 */

export const TOOL_SUMMARY_MAX_CHARS = 160;

/**
 * Extract only the hostname from an absolute http(s) URL. Credentials, port,
 * path, query and fragment are dropped; a non-http(s) or malformed value is
 * refused rather than passed through.
 */
export function hostnameOnly(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  return host === "" ? null : host;
}

/** Collapse whitespace and cap length so an observer cannot receive a document. */
export function sanitizeToolSummary(value) {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed === "") return null;
  return collapsed.slice(0, TOOL_SUMMARY_MAX_CHARS);
}

/**
 * Summary for a tool that is about to run. A URL-shaped input contributes only
 * its host; a search query and every other argument stay out of the event.
 */
export function summarizeToolStart(input) {
  const host = hostnameOnly(input?.url);
  if (!host) return null;
  return sanitizeToolSummary(`打开 ${host}`);
}

/**
 * Summary for a finished tool. A result count is preferred over a host so a
 * search reports "已获 N 条结果"; a page read reports its host. Error results
 * never echo provider text.
 */
export function summarizeToolResult(details, { ok = true } = {}) {
  const record = details && typeof details === "object" && !Array.isArray(details) ? details : {};
  if (Number.isSafeInteger(record.count) && record.count >= 0) {
    return sanitizeToolSummary(`已获 ${record.count} 条结果`);
  }
  const host = hostnameOnly(record.finalUrl) ?? hostnameOnly(record.url);
  if (host) return sanitizeToolSummary(ok ? `已读取 ${host}` : `读取失败 ${host}`);
  return ok ? null : "调用失败";
}
