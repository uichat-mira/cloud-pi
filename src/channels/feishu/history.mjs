/**
 * Normalize Feishu chat history into bounded, prompt-safe entries.
 *
 * `im.v1.message.list` returns newest-first items. A group @ turn only needs a
 * small recent window, human text only, excluding the triggering message
 * itself. History is untrusted group data: this module never persists it and
 * only keeps plain text plus a display name.
 */
export const FEISHU_GROUP_HISTORY_DEFAULTS = Object.freeze({
  limit: 30,
  maxChars: 4_000,
  maxEntryChars: 800,
  pageSize: 50,
});

function trimText(value, maxChars) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const chars = Array.from(trimmed);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : trimmed;
}

function parseTextContent(content) {
  if (typeof content !== "string") return "";
  try {
    const parsed = JSON.parse(content);
    return typeof parsed?.text === "string" ? parsed.text : "";
  } catch {
    return "";
  }
}

function stripMentionKeys(text, mentions) {
  let out = text;
  if (!Array.isArray(mentions)) return out.trim();
  for (const mention of mentions) {
    const key = typeof mention?.key === "string" ? mention.key : "";
    if (key) out = out.split(key).join("");
  }
  return out.trim();
}

function normalizeEntry(item, maxEntryChars) {
  if (!item || typeof item !== "object") return null;
  if (item.deleted === true) return null;
  if (item.msg_type !== "text") return null;
  const senderType = item.sender?.sender_type;
  if (typeof senderType === "string" && senderType !== "user") return null;
  const rawText = parseTextContent(item.body?.content);
  const content = trimText(stripMentionKeys(rawText, item.mentions), maxEntryChars);
  if (!content) return null;
  const messageId = typeof item.message_id === "string" ? item.message_id.trim() : "";
  const senderName = trimText(typeof item.sender?.sender_name === "string" ? item.sender.sender_name : "", 80);
  const senderId = trimText(typeof item.sender?.id === "string" ? item.sender.id : "", 120);
  const createTime = Number(item.create_time);
  return {
    ...(messageId ? { messageId } : {}),
    senderName,
    senderId,
    content,
    ...(Number.isFinite(createTime) ? { at: createTime * 1000 } : {}),
  };
}

/**
 * @param {unknown} items raw `im.v1.message.list` items (newest-first)
 * @param {{excludeMessageId?:string, limit?:number, maxChars?:number, maxEntryChars?:number}} [options]
 * @returns {Array<{messageId?:string, senderName:string, senderId:string, content:string, at?:number}>}
 *   entries ordered oldest → newest
 */
export function normalizeFeishuGroupHistory(items, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : FEISHU_GROUP_HISTORY_DEFAULTS.limit;
  const maxChars =
    Number.isInteger(options.maxChars) && options.maxChars > 0
      ? options.maxChars
      : FEISHU_GROUP_HISTORY_DEFAULTS.maxChars;
  const maxEntryChars = Math.min(
    Number.isInteger(options.maxEntryChars) && options.maxEntryChars > 0
      ? options.maxEntryChars
      : FEISHU_GROUP_HISTORY_DEFAULTS.maxEntryChars,
    maxChars,
  );
  const excludeMessageId = typeof options.excludeMessageId === "string" ? options.excludeMessageId.trim() : "";

  const rawItems = Array.isArray(items) ? [...items] : [];
  rawItems.sort((a, b) => Number(b?.create_time ?? 0) - Number(a?.create_time ?? 0));

  const seen = new Set();
  const newestFirst = [];
  for (const item of rawItems) {
    const entry = normalizeEntry(item, maxEntryChars);
    if (!entry) continue;
    if (excludeMessageId && entry.messageId === excludeMessageId) continue;
    if (entry.messageId) {
      if (seen.has(entry.messageId)) continue;
      seen.add(entry.messageId);
    }
    newestFirst.push(entry);
    if (newestFirst.length >= limit) break;
  }

  const kept = [];
  let total = 0;
  for (const entry of newestFirst) {
    const chars = Array.from(entry.content).length;
    if (kept.length > 0 && total + chars > maxChars) break;
    kept.push(entry);
    total += chars;
  }
  return kept.reverse();
}
