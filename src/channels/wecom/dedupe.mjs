import { createDedupeStore } from "../dedupe.mjs";

export {
  DEFAULT_DEDUPE_TTL_MS as DEFAULT_WECOM_DEDUPE_TTL_MS,
  DEFAULT_DEDUPE_MAX_ENTRIES as DEFAULT_WECOM_DEDUPE_MAX_ENTRIES,
} from "../dedupe.mjs";

/** WeCom callers expect the reserved key or null rather than a boolean. */
export function createWecomDedupeStore(options) {
  const store = createDedupeStore(options);
  return {
    reserve(key) { return store.reserve(key) ? key : null; },
    has: store.has,
    get size() { return store.size; },
  };
}
