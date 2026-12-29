/**
 * Reserve synchronously before dispatch. Entries expire or are evicted oldest
 * first. This store is per channel instance and does not survive a restart.
 */
export const DEFAULT_DEDUPE_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_DEDUPE_MAX_ENTRIES = 2_048;

export function createDedupeStore({
  ttlMs = DEFAULT_DEDUPE_TTL_MS,
  maxEntries = DEFAULT_DEDUPE_MAX_ENTRIES,
  now = Date.now,
} = {}) {
  const entries = new Map();

  function prune(at) {
    for (const [key, expiresAt] of entries) {
      if (expiresAt > at) break;
      entries.delete(key);
    }
  }

  function evictOverflow() {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done) return;
      entries.delete(oldest.value);
    }
  }

  return {
    /**
     * Reserve a key. Returns true for the first caller and false for a
     * duplicate or an empty key.
     */
    reserve(key) {
      if (typeof key !== "string" || key.length === 0) return false;
      const at = now();
      prune(at);
      const expiresAt = entries.get(key);
      if (expiresAt !== undefined && expiresAt > at) return false;
      entries.delete(key);
      entries.set(key, at + ttlMs);
      evictOverflow();
      return true;
    },

    has(key) {
      if (typeof key !== "string" || key.length === 0) return false;
      const expiresAt = entries.get(key);
      if (expiresAt === undefined) return false;
      if (expiresAt <= now()) {
        entries.delete(key);
        return false;
      }
      return true;
    },

    get size() {
      prune(now());
      return entries.size;
    },
  };
}
