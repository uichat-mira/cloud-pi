/**
 * Account-isolated long-term memory entries (AGT-117).
 *
 * Layout:
 *
 *   <STATE_DIR>/memory/<accountId>/<memoryId>.json
 *
 * Every entry is addressed by both `accountId` and `memoryId`, so a caller that
 * presents another account's id resolves to a different directory and a plain
 * `not_found`. Recall only ever reads the current account's directory; there is
 * no cross-account lookup, list or injection path.
 *
 * Writes are governed by `createMemoryWriteTool()` (conversation runs only);
 * this store enforces the storage-side invariants (size, credential-like
 * content, per-account cap) even if a future caller bypasses the tool.
 */
import { createKeyedQueue } from "../keyed-queue.mjs";
import { randomBytes } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { atomicWriteFile } from "../fs/atomic.mjs";
import { ASK_STATE_ENV, isValidAccountId } from "../ask/store.mjs";

export const MEMORY_ID_PATTERN = /^m-\d{8}T\d{6}-[a-z0-9]{6}$/;

export const MEMORY_DEFAULTS = Object.freeze({
  stateDir: ".work/cloud-agent",
  maxEntries: 500,
  maxContentChars: 2_000,
  maxTags: 16,
  maxTagChars: 64,
  recallLimit: 10,
});

export const MEMORY_ERROR = Object.freeze({
  INVALID_ACCOUNT_ID: "invalid_account_id",
  INVALID_MEMORY_ID: "invalid_memory_id",
  INVALID_REQUEST: "invalid_request",
  NOT_FOUND: "not_found",
  FORBIDDEN_CONTENT: "forbidden_content",
  PARSE_ERROR: "parse_error",
});

export class MemoryStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MemoryStoreError";
    this.code = code;
  }
}

const FORBIDDEN_CONTENT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(password|passwd)\b\s*[:=]/i,
  /\b(api[_-]?key|secret|access[_-]?token|refresh[_-]?token)\b\s*[:=]/i,
  /\bbearer\s+[A-Za-z0-9._-]{8,}/i,
];

/** Reject credential-looking memory text instead of silently truncating it. */
export function assertMemoryContent(content) {
  if (typeof content !== "string") {
    throw new MemoryStoreError(MEMORY_ERROR.INVALID_REQUEST, "memory content is required");
  }
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    throw new MemoryStoreError(MEMORY_ERROR.INVALID_REQUEST, "memory content must not be empty");
  }
  if (trimmed.length > MEMORY_DEFAULTS.maxContentChars) {
    throw new MemoryStoreError(
      MEMORY_ERROR.INVALID_REQUEST,
      `memory content must not exceed ${MEMORY_DEFAULTS.maxContentChars} characters`,
    );
  }
  if (FORBIDDEN_CONTENT.some((pattern) => pattern.test(trimmed))) {
    throw new MemoryStoreError(
      MEMORY_ERROR.FORBIDDEN_CONTENT,
      "memory content looks like a credential; store a reference, not the secret",
    );
  }
  return trimmed;
}

function normalizeTags(tags) {
  if (tags === undefined) return [];
  if (!Array.isArray(tags)) {
    throw new MemoryStoreError(MEMORY_ERROR.INVALID_REQUEST, "tags must be an array of strings");
  }
  const cleaned = [];
  for (const tag of tags) {
    if (typeof tag !== "string") {
      throw new MemoryStoreError(MEMORY_ERROR.INVALID_REQUEST, "tags must be strings");
    }
    const value = tag.trim();
    if (value.length === 0) continue;
    if (value.length > MEMORY_DEFAULTS.maxTagChars) {
      throw new MemoryStoreError(MEMORY_ERROR.INVALID_REQUEST, "tag is too long");
    }
    if (!cleaned.includes(value)) cleaned.push(value);
  }
  if (cleaned.length > MEMORY_DEFAULTS.maxTags) {
    throw new MemoryStoreError(MEMORY_ERROR.INVALID_REQUEST, "too many tags");
  }
  return cleaned;
}

function isIsoTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function clone(value) {
  return structuredClone(value);
}

export function isValidMemoryId(value) {
  return typeof value === "string" && MEMORY_ID_PATTERN.test(value);
}

export function resolveMemoryRoot({ stateDir, env = process.env } = {}) {
  if (typeof stateDir === "string" && stateDir.trim()) return resolve(stateDir.trim(), "memory");
  const fromEnv = env?.[ASK_STATE_ENV];
  if (typeof fromEnv === "string" && fromEnv.trim()) return resolve(fromEnv.trim(), "memory");
  return resolve(MEMORY_DEFAULTS.stateDir, "memory");
}

function compactStamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, "").slice(0, 15);
}

export function generateMemoryId({ now = new Date(), random = randomBytes } = {}) {
  return `m-${compactStamp(now)}-${Buffer.from(random(3)).toString("hex").slice(0, 6)}`;
}

function assertAccountId(accountId) {
  if (!isValidAccountId(accountId)) {
    throw new MemoryStoreError(
      MEMORY_ERROR.INVALID_ACCOUNT_ID,
      `accountId must be one safe path segment, got ${JSON.stringify(accountId)}`,
    );
  }
  return accountId;
}

function safeJoin(root, ...segments) {
  const base = resolve(root);
  const target = resolve(base, ...segments);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (target !== base && !target.startsWith(prefix)) {
    throw new MemoryStoreError(MEMORY_ERROR.INVALID_MEMORY_ID, "resolved memory path escapes the memory root");
  }
  return target;
}

function assertMemoryShape(record, { expectAccountId, expectMemoryId } = {}) {
  const fail = (reason) => {
    throw new MemoryStoreError(MEMORY_ERROR.PARSE_ERROR, `invalid memory record: ${reason}`);
  };
  if (!record || typeof record !== "object" || Array.isArray(record)) fail("not a JSON object");
  if (!isValidMemoryId(record.memoryId)) fail("malformed memoryId");
  if (!isValidAccountId(record.accountId)) fail("malformed accountId");
  if (expectAccountId && record.accountId !== expectAccountId) fail("accountId does not match directory");
  if (expectMemoryId && record.memoryId !== expectMemoryId) fail("memoryId does not match file");
  if (typeof record.content !== "string" || record.content.length === 0) fail("content must be a non-empty string");
  if (!Array.isArray(record.tags) || record.tags.some((tag) => typeof tag !== "string")) fail("tags must be strings");
  if (record.sourceConversationId !== null && typeof record.sourceConversationId !== "string") {
    fail("sourceConversationId must be a string or null");
  }
  if (record.sourceMessageId !== null && typeof record.sourceMessageId !== "string") {
    fail("sourceMessageId must be a string or null");
  }
  if (!isIsoTimestamp(record.createdAt)) fail("createdAt must be an ISO timestamp");
  if (!isIsoTimestamp(record.lastUsedAt)) fail("lastUsedAt must be an ISO timestamp");
  return record;
}

const wordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

function terms(text) {
  const tokens = new Set();
  for (const { segment, isWordLike } of wordSegmenter.segment(String(text ?? "").toLowerCase())) {
    if (isWordLike && segment.length >= 2) tokens.add(segment);
  }
  return tokens;
}

/**
 * Deterministic, explainable recall. There is intentionally no vector search:
 * query terms that intersect tags or content rank first, then most recently
 * used. All entries are current-account only.
 */
export function rankMemories(records, query) {
  const queryTerms = terms(query);
  const queryLower = String(query ?? "").toLowerCase();
  // A term occurring in most entries is poor evidence by itself. Use
  // positive inverse document frequency; explicit tags and phrases still win.
  const matches = records.map((record) => [...terms(record.content)].filter((term) => queryTerms.has(term)));
  const frequency = new Map();
  for (const row of matches) {
    for (const term of row) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  }
  return records
    .map((record, index) => {
      let score = queryLower && record.content.toLowerCase().includes(queryLower) ? 1 : 0;
      for (const tag of record.tags) {
        const tagLower = tag.toLowerCase();
        if (tagLower && queryLower.includes(tagLower)) score += 2;
        if (queryTerms.has(tagLower)) score += 1;
      }
      for (const term of matches[index]) {
        const count = frequency.get(term);
        if (records.length === 1 || count * 2 <= records.length) score += Math.log1p(records.length / count);
      }
      return { record, score };
    })
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      const at = Date.parse(b.record.lastUsedAt);
      const bt = Date.parse(a.record.lastUsedAt);
      if (at !== bt) return at - bt;
      return a.record.memoryId < b.record.memoryId ? 1 : -1;
    });
}

/**
 * @param {{ stateDir?: string, env?: Record<string,string>, now?: () => Date,
 *   maxEntries?: number, maxContentChars?: number }} [options]
 */
export function createMemoryStore({
  stateDir,
  env = process.env,
  now = () => new Date(),
  maxEntries = MEMORY_DEFAULTS.maxEntries,
  maxContentChars = MEMORY_DEFAULTS.maxContentChars,
} = {}) {
  const rootDir = resolveMemoryRoot({ stateDir, env });
  const clock = typeof now === "function" ? now : () => new Date(now);
  const { run: withAccountLock } = createKeyedQueue();

  function accountDir(accountId) {
    assertAccountId(accountId);
    return safeJoin(rootDir, accountId);
  }

  function memoryFile(accountId, memoryId) {
    return safeJoin(accountDir(accountId), `${memoryId}.json`);
  }

  async function readAllUnlocked(accountId) {
    let entries;
    try {
      entries = await readdir(accountDir(accountId), { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
      throw error;
    }
    const records = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const memoryId = entry.name.slice(0, -".json".length);
      if (!isValidMemoryId(memoryId)) continue;
      try {
        const parsed = JSON.parse(await readFile(safeJoin(accountDir(accountId), entry.name), "utf8"));
        records.push(assertMemoryShape(parsed, { expectAccountId: accountId, expectMemoryId: memoryId }));
      } catch {
        // A corrupt entry is skipped, never served or injected.
      }
    }
    return records;
  }

  async function list(accountId) {
    assertAccountId(accountId);
    const records = await readAllUnlocked(accountId);
    records.sort((a, b) => {
      const at = Date.parse(b.lastUsedAt);
      const bt = Date.parse(a.lastUsedAt);
      if (at !== bt) return at - bt;
      return a.memoryId < b.memoryId ? 1 : -1;
    });
    return records.map(clone);
  }

  async function get(accountId, memoryId) {
    assertAccountId(accountId);
    if (!isValidMemoryId(memoryId)) return null;
    try {
      const parsed = JSON.parse(await readFile(memoryFile(accountId, memoryId), "utf8"));
      return clone(assertMemoryShape(parsed, { expectAccountId: accountId, expectMemoryId: memoryId }));
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
      if (error instanceof MemoryStoreError) throw error;
      throw new MemoryStoreError(MEMORY_ERROR.PARSE_ERROR, "memory file is not valid JSON");
    }
  }

  async function create({
    accountId,
    content,
    tags,
    sourceConversationId = null,
    sourceMessageId = null,
    createdAt,
  } = {}) {
    assertAccountId(accountId);
    if (typeof content === "string" && content.length > maxContentChars) {
      throw new MemoryStoreError(
        MEMORY_ERROR.INVALID_REQUEST,
        `memory content must not exceed ${maxContentChars} characters`,
      );
    }
    const storedContent = assertMemoryContent(content);
    const storedTags = normalizeTags(tags);
    const at = createdAt ?? clock().toISOString();
    if (!isIsoTimestamp(at)) {
      throw new MemoryStoreError(MEMORY_ERROR.INVALID_REQUEST, "createdAt must be an ISO timestamp");
    }
    return withAccountLock(accountId, async () => {
      const existing = await readAllUnlocked(accountId);
      if (existing.length >= maxEntries) {
        const evictable = [...existing].sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt));
        const removeCount = existing.length - maxEntries + 1;
        for (const record of evictable.slice(0, removeCount)) {
          await rm(memoryFile(accountId, record.memoryId), { force: true });
        }
      }
      const record = {
        memoryId: generateMemoryId({ now: clock() }),
        accountId,
        content: storedContent,
        tags: storedTags,
        sourceConversationId: sourceConversationId ?? null,
        sourceMessageId: sourceMessageId ?? null,
        createdAt: at,
        lastUsedAt: at,
      };
      assertMemoryShape(record, { expectAccountId: accountId, expectMemoryId: record.memoryId });
      await atomicWriteFile(memoryFile(accountId, record.memoryId), `${JSON.stringify(record)}\n`);
      return clone(record);
    });
  }

  async function remove(accountId, memoryId) {
    assertAccountId(accountId);
    if (!isValidMemoryId(memoryId)) return false;
    return withAccountLock(accountId, async () => {
      const existing = await get(accountId, memoryId);
      if (!existing) return false;
      await rm(memoryFile(accountId, memoryId), { force: true });
      return true;
    });
  }

  /**
   * Recall up to `limit` entries for a prompt. Returned ids are updated in
   * `lastUsedAt` so future recall order is explainable; `nowMs` is injected for
   * deterministic tests.
   */
  async function recall(accountId, query, { limit = MEMORY_DEFAULTS.recallLimit } = {}) {
    assertAccountId(accountId);
    return withAccountLock(accountId, async () => {
      const records = await readAllUnlocked(accountId);
      const ranked = rankMemories(records, query).filter(({ score }) => score > 0).slice(0, Math.max(0, limit));
      const usedAt = clock().toISOString();
      for (const entry of ranked) {
        entry.record.lastUsedAt = usedAt;
        await atomicWriteFile(memoryFile(accountId, entry.record.memoryId), `${JSON.stringify(entry.record)}\n`);
      }
      return ranked.map((entry) => clone(entry.record));
    });
  }

  async function detachSourceConversation(accountId, conversationId) {
    assertAccountId(accountId);
    if (typeof conversationId !== "string" || conversationId.length === 0) return 0;
    return withAccountLock(accountId, async () => {
      const records = await readAllUnlocked(accountId);
      let changed = 0;
      for (const record of records) {
        if (record.sourceConversationId !== conversationId) continue;
        record.sourceConversationId = null;
        record.sourceMessageId = null;
        await atomicWriteFile(memoryFile(accountId, record.memoryId), `${JSON.stringify(record)}\n`);
        changed += 1;
      }
      return changed;
    });
  }

  async function deleteBySourceConversation(accountId, conversationId) {
    assertAccountId(accountId);
    if (typeof conversationId !== "string" || conversationId.length === 0) return 0;
    return withAccountLock(accountId, async () => {
      const records = await readAllUnlocked(accountId);
      let removed = 0;
      for (const record of records) {
        if (record.sourceConversationId !== conversationId) continue;
        await rm(memoryFile(accountId, record.memoryId), { force: true });
        removed += 1;
      }
      return removed;
    });
  }

  return {
    rootDir,
    now: clock,
    create,
    get,
    list,
    remove,
    recall,
    detachSourceConversation,
    deleteBySourceConversation,
    assertContent: assertMemoryContent,
  };
}
