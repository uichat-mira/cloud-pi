/**
 * Bounded in-memory history of QQ group messages observed while connected.
 *
 * QQ's bot platform does not expose a general history API; the group "all
 * messages" setting only streams live events. This store keeps a small recent
 * window per group so an @ mention can include prior group chatter as context.
 * It is intentionally process-local: nothing is persisted or shared with the
 * bound account conversation.
 */
export const QQ_GROUP_HISTORY_DEFAULTS = Object.freeze({
  limit: 30,
  maxChars: 4_000,
  maxEntryChars: 800,
  maxGroups: 100,
});

function trimText(value, maxChars) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const chars = Array.from(trimmed);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : trimmed;
}

export function createQqGroupHistoryStore({
  limit = QQ_GROUP_HISTORY_DEFAULTS.limit,
  maxChars = QQ_GROUP_HISTORY_DEFAULTS.maxChars,
  maxEntryChars = QQ_GROUP_HISTORY_DEFAULTS.maxEntryChars,
  maxGroups = QQ_GROUP_HISTORY_DEFAULTS.maxGroups,
} = {}) {
  const groups = new Map();
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : QQ_GROUP_HISTORY_DEFAULTS.limit;
  const safeMaxChars = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : QQ_GROUP_HISTORY_DEFAULTS.maxChars;
  const safeEntryChars = Math.min(
    Number.isInteger(maxEntryChars) && maxEntryChars > 0 ? maxEntryChars : QQ_GROUP_HISTORY_DEFAULTS.maxEntryChars,
    safeMaxChars,
  );
  const safeMaxGroups =
    Number.isInteger(maxGroups) && maxGroups > 0 ? maxGroups : QQ_GROUP_HISTORY_DEFAULTS.maxGroups;

  function normalizeEntry(raw) {
    if (!raw || typeof raw !== "object") return null;
    const content = trimText(raw.content, safeEntryChars);
    if (!content) return null;
    const messageId = typeof raw.messageId === "string" ? raw.messageId.trim() : "";
    const senderName = trimText(raw.senderName, 80);
    const senderId = trimText(raw.senderId, 120);
    return {
      ...(messageId ? { messageId } : {}),
      senderName,
      senderId,
      content,
      ...(Number.isFinite(raw.at) ? { at: raw.at } : {}),
    };
  }

  function trim(entries) {
    while (entries.length > safeLimit) entries.shift();
    let total = entries.reduce((sum, entry) => sum + Array.from(entry.content).length, 0);
    while (entries.length > 1 && total > safeMaxChars) {
      const removed = entries.shift();
      total -= Array.from(removed.content).length;
    }
    return entries;
  }

  function append(groupKey, raw) {
    const key = typeof groupKey === "string" ? groupKey.trim() : "";
    if (!key) return false;
    const entry = normalizeEntry(raw);
    if (!entry) return false;
    let entries = groups.get(key);
    if (!entries) {
      if (groups.size >= safeMaxGroups) {
        const oldest = groups.keys().next().value;
        groups.delete(oldest);
      }
      entries = [];
      groups.set(key, entries);
    }
    if (entry.messageId && entries.some((existing) => existing.messageId === entry.messageId)) return false;
    entries.push(entry);
    trim(entries);
    return true;
  }

  function list(groupKey) {
    const key = typeof groupKey === "string" ? groupKey.trim() : "";
    const entries = key ? groups.get(key) : undefined;
    return entries ? entries.map((entry) => ({ ...entry })) : [];
  }

  function clear(groupKey) {
    const key = typeof groupKey === "string" ? groupKey.trim() : "";
    if (key) groups.delete(key);
  }

  function clearAll() {
    groups.clear();
  }

  return {
    append,
    list,
    clear,
    clearAll,
    get size() {
      return groups.size;
    },
  };
}
