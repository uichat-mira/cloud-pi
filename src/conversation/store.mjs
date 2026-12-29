/**
 * Account-isolated persistence for multi-turn conversations (AGT-117).
 *
 * Layout (see docs/architecture/conversation-and-memory-v1.md):
 *
 *   <STATE_DIR>/conversations/<accountId>/<conversationId>/conversation.json
 *   <STATE_DIR>/conversations/<accountId>/<conversationId>/messages/<seq>-<messageId>.json
 *
 * A conversation is addressed by both `accountId` and `conversationId`; both are
 * validated single path segments, so another account resolves to a different
 * path and therefore a plain `not_found`. Deleting a conversation removes its
 * whole directory: metadata, message bodies and any message cursor disappear in
 * one recursive delete.
 */
import { createKeyedQueue } from "../keyed-queue.mjs";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { atomicWriteFile } from "../fs/atomic.mjs";
import { ASK_STATE_ENV, isValidAccountId } from "../ask/store.mjs";

export const CONVERSATION_ID_PATTERN = /^c-\d{8}T\d{6}-[a-z0-9]{6}$/;
export const MESSAGE_ID_PATTERN = /^msg-\d{8}T\d{6}-[a-z0-9]{6}$/;
const MESSAGE_ATTACHMENT_ID_PATTERN = /^att-\d{8}T\d{6}-[a-z0-9]{6}$/;
const MAX_MESSAGE_ATTACHMENT_IDS = 50;

export const CONVERSATION_STATUS = Object.freeze({
  DONE: "done",
  CANCELLED: "cancelled",
  ERROR: "error",
  RUNNING: "running",
});

export const CONVERSATION_ERROR = Object.freeze({
  INVALID_ACCOUNT_ID: "invalid_account_id",
  INVALID_CONVERSATION_ID: "invalid_conversation_id",
  INVALID_MESSAGE_ID: "invalid_message_id",
  INVALID_REQUEST: "invalid_request",
  NOT_FOUND: "not_found",
  PARSE_ERROR: "parse_error",
});

export const CONVERSATION_STATE_ENV = ASK_STATE_ENV;
export const CONVERSATION_DEFAULTS = Object.freeze({ stateDir: ".work/cloud-agent" });

export class ConversationStoreError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "ConversationStoreError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIsoTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function clone(value) {
  return structuredClone(value);
}

export function isValidConversationId(value) {
  return typeof value === "string" && CONVERSATION_ID_PATTERN.test(value);
}

export function isValidMessageId(value) {
  return typeof value === "string" && MESSAGE_ID_PATTERN.test(value);
}

export function resolveConversationRoot({ stateDir, env = process.env } = {}) {
  if (typeof stateDir === "string" && stateDir.trim()) {
    return resolve(stateDir.trim(), "conversations");
  }
  const fromEnv = env?.[CONVERSATION_STATE_ENV];
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return resolve(fromEnv.trim(), "conversations");
  }
  return resolve(CONVERSATION_DEFAULTS.stateDir, "conversations");
}

function compactStamp(now) {
  return new Date(now).toISOString().replace(/[-:]/g, "").slice(0, 15);
}

export function generateConversationId({ now = new Date(), random = randomBytes } = {}) {
  return `c-${compactStamp(now)}-${Buffer.from(random(3)).toString("hex").slice(0, 6)}`;
}

export function generateMessageId({ now = new Date(), random = randomBytes } = {}) {
  return `msg-${compactStamp(now)}-${Buffer.from(random(3)).toString("hex").slice(0, 6)}`;
}

function assertAccountId(accountId) {
  if (!isValidAccountId(accountId)) {
    throw new ConversationStoreError(
      CONVERSATION_ERROR.INVALID_ACCOUNT_ID,
      `accountId must be one safe path segment, got ${JSON.stringify(accountId)}`,
    );
  }
  return accountId;
}

function assertConversationId(conversationId) {
  if (!isValidConversationId(conversationId)) {
    throw new ConversationStoreError(
      CONVERSATION_ERROR.INVALID_CONVERSATION_ID,
      `conversationId must match ${CONVERSATION_ID_PATTERN}`,
    );
  }
  return conversationId;
}

function safeJoin(root, ...segments) {
  const base = resolve(root);
  const target = resolve(base, ...segments);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (target !== base && !target.startsWith(prefix)) {
    throw new ConversationStoreError(
      CONVERSATION_ERROR.INVALID_CONVERSATION_ID,
      `resolved conversation path escapes the conversation root: ${JSON.stringify(segments)}`,
    );
  }
  return target;
}

function assertConversationShape(record, { expectAccountId, expectConversationId } = {}) {
  const fail = (reason) => {
    throw new ConversationStoreError(CONVERSATION_ERROR.PARSE_ERROR, `invalid conversation record: ${reason}`);
  };
  if (!isPlainObject(record)) fail("not a JSON object");
  if (!isValidConversationId(record.conversationId)) fail("malformed conversationId");
  if (!isValidAccountId(record.accountId)) fail("malformed accountId");
  if (expectAccountId && record.accountId !== expectAccountId) fail("accountId does not match directory");
  if (expectConversationId && record.conversationId !== expectConversationId) {
    fail("conversationId does not match directory");
  }
  if (typeof record.title !== "string" || record.title.length === 0) fail("title must be a non-empty string");
  if (!isIsoTimestamp(record.createdAt)) fail("createdAt must be an ISO timestamp");
  if (!isIsoTimestamp(record.updatedAt)) fail("updatedAt must be an ISO timestamp");
  if (!Number.isInteger(record.turnCount) || record.turnCount < 0) fail("turnCount must be a non-negative integer");
  if (record.lastRunId !== null && typeof record.lastRunId !== "string") fail("lastRunId must be a string or null");
  if (record.activeRunId !== null && typeof record.activeRunId !== "string") {
    fail("activeRunId must be a string or null");
  }
  if (
    record.modelId !== undefined &&
    record.modelId !== null &&
    (typeof record.modelId !== "string" || record.modelId.length === 0 || record.modelId.length > 200)
  ) {
    fail("modelId must be a non-empty string or null");
  }
  return record;
}

function assertMessageShape(record, { expectAccountId, expectConversationId } = {}) {
  const fail = (reason) => {
    throw new ConversationStoreError(CONVERSATION_ERROR.PARSE_ERROR, `invalid message record: ${reason}`);
  };
  if (!isPlainObject(record)) fail("not a JSON object");
  if (!isValidMessageId(record.messageId)) fail("malformed messageId");
  if (!isValidConversationId(record.conversationId)) fail("malformed conversationId");
  if (!isValidAccountId(record.accountId)) fail("malformed accountId");
  if (expectAccountId && record.accountId !== expectAccountId) fail("accountId does not match directory");
  if (expectConversationId && record.conversationId !== expectConversationId) {
    fail("conversationId does not match directory");
  }
  if (record.role !== "user" && record.role !== "assistant") fail("role must be user or assistant");
  if (typeof record.content !== "string") fail("content must be a string");
  if (!isIsoTimestamp(record.createdAt)) fail("createdAt must be an ISO timestamp");
  if (record.runId !== null && typeof record.runId !== "string") fail("runId must be a string or null");
  if (!Object.values(CONVERSATION_STATUS).includes(record.status)) fail("unknown status");
  if (!Number.isInteger(record.seq) || record.seq < 1) fail("seq must be a positive integer");
  if (record.attachmentIds !== undefined) {
    if (!Array.isArray(record.attachmentIds) || record.attachmentIds.length > MAX_MESSAGE_ATTACHMENT_IDS) {
      fail("attachmentIds must be a bounded array");
    }
    const seen = new Set();
    for (const attachmentId of record.attachmentIds) {
      if (typeof attachmentId !== "string" || !MESSAGE_ATTACHMENT_ID_PATTERN.test(attachmentId)) {
        fail("attachmentIds contains an invalid id");
      }
      if (seen.has(attachmentId)) fail("attachmentIds must not contain duplicates");
      seen.add(attachmentId);
    }
  }
  return record;
}

function validateMessageAttachmentIds(value) {
  if (!Array.isArray(value) || value.length > MAX_MESSAGE_ATTACHMENT_IDS) {
    throw new ConversationStoreError(
      CONVERSATION_ERROR.INVALID_REQUEST,
      `attachmentIds must be an array of at most ${MAX_MESSAGE_ATTACHMENT_IDS} ids`,
    );
  }
  const seen = new Set();
  const ids = [];
  for (const attachmentId of value) {
    if (typeof attachmentId !== "string" || !MESSAGE_ATTACHMENT_ID_PATTERN.test(attachmentId)) {
      throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_REQUEST, "attachmentIds contains an invalid id");
    }
    if (seen.has(attachmentId)) {
      throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_REQUEST, "attachmentIds must not contain duplicates");
    }
    seen.add(attachmentId);
    ids.push(attachmentId);
  }
  return ids;
}

function messageFileName(record) {
  return `${String(record.seq).padStart(8, "0")}-${record.messageId}.json`;
}

/**
 * Create one conversation store bound to a state root.
 *
 * @param {{ stateDir?: string, env?: Record<string,string>, now?: () => Date }} [options]
 */
export function createConversationStore({ stateDir, env = process.env, now = () => new Date() } = {}) {
  const rootDir = resolveConversationRoot({ stateDir, env });
  const clock = typeof now === "function" ? now : () => new Date(now);
  const { run: withLock } = createKeyedQueue();

  function conversationDir(accountId, conversationId) {
    assertAccountId(accountId);
    assertConversationId(conversationId);
    return safeJoin(rootDir, accountId, conversationId);
  }

  function messagesDir(accountId, conversationId) {
    return safeJoin(conversationDir(accountId, conversationId), "messages");
  }

  function conversationFile(accountId, conversationId) {
    return safeJoin(conversationDir(accountId, conversationId), "conversation.json");
  }

  async function readConversation(accountId, conversationId) {
    let raw;
    try {
      raw = await readFile(conversationFile(accountId, conversationId), "utf8");
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
      throw error;
    }
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      throw new ConversationStoreError(CONVERSATION_ERROR.PARSE_ERROR, "conversation.json is not valid JSON");
    }
    return assertConversationShape(record, {
      expectAccountId: accountId,
      expectConversationId: conversationId,
    });
  }

  async function writeConversation(record) {
    assertConversationShape(record, {
      expectAccountId: record.accountId,
      expectConversationId: record.conversationId,
    });
    await atomicWriteFile(conversationFile(record.accountId, record.conversationId), `${JSON.stringify(record, null, 2)}\n`);
    return clone(record);
  }

  async function createConversation({ accountId, title, modelId, createdAt } = {}) {
    assertAccountId(accountId);
    const conversationId = generateConversationId({ now: clock() });
    const at = createdAt ?? clock().toISOString();
    if (!isIsoTimestamp(at)) {
      throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_REQUEST, "createdAt must be an ISO timestamp");
    }
    if (
      modelId !== undefined &&
      modelId !== null &&
      (typeof modelId !== "string" || modelId.length === 0 || modelId.length > 200)
    ) {
      throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_REQUEST, "modelId must be a non-empty string");
    }
    const record = {
      conversationId,
      accountId,
      title: typeof title === "string" && title.length > 0 ? title : "新会话",
      createdAt: at,
      updatedAt: at,
      turnCount: 0,
      lastRunId: null,
      activeRunId: null,
      modelId: typeof modelId === "string" && modelId.length > 0 ? modelId : null,
    };
    return withLock(`${accountId}\u0000${conversationId}`, async () => {
      await mkdir(messagesDir(accountId, conversationId), { recursive: true });
      return await writeConversation(record);
    });
  }

  async function getConversation(accountId, conversationId) {
    assertAccountId(accountId);
    if (!isValidConversationId(conversationId)) return null;
    return clone(await readConversation(accountId, conversationId));
  }

  async function listConversations(accountId) {
    assertAccountId(accountId);
    const accountDir = safeJoin(rootDir, accountId);
    let entries;
    try {
      entries = await readdir(accountDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
      throw error;
    }
    const records = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidConversationId(entry.name)) continue;
      try {
        const record = await readConversation(accountId, entry.name);
        if (record) records.push(record);
      } catch {
        // A corrupt/foreign directory is skipped, not served.
      }
    }
    records.sort((a, b) => {
      const at = Date.parse(b.updatedAt);
      const bt = Date.parse(a.updatedAt);
      if (at !== bt) return at - bt;
      return a.conversationId < b.conversationId ? 1 : -1;
    });
    return records.map(clone);
  }

  async function updateConversation(accountId, conversationId, patch = {}) {
    return withLock(`${accountId}\u0000${conversationId}`, async () => {
      const record = await readConversation(accountId, conversationId);
      if (!record) {
        throw new ConversationStoreError(CONVERSATION_ERROR.NOT_FOUND, `conversation not found: ${conversationId}`);
      }
      if (patch.title !== undefined) {
        if (typeof patch.title !== "string" || patch.title.length === 0) {
          throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_REQUEST, "title must be a non-empty string");
        }
        record.title = patch.title;
      }
      if (patch.turnCount !== undefined) record.turnCount = patch.turnCount;
      if (patch.lastRunId !== undefined) record.lastRunId = patch.lastRunId;
      if (patch.activeRunId !== undefined) record.activeRunId = patch.activeRunId;
      if (patch.modelId !== undefined) {
        if (
          patch.modelId !== null &&
          (typeof patch.modelId !== "string" || patch.modelId.length === 0 || patch.modelId.length > 200)
        ) {
          throw new ConversationStoreError(
            CONVERSATION_ERROR.INVALID_REQUEST,
            "modelId must be a non-empty string or null",
          );
        }
        record.modelId = patch.modelId;
      }
      record.updatedAt = patch.updatedAt ?? clock().toISOString();
      return await writeConversation(record);
    });
  }

  async function readMessageRecords(accountId, conversationId) {
    const dir = messagesDir(accountId, conversationId);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
      throw error;
    }
    const records = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(await readFile(safeJoin(dir, entry.name), "utf8"));
        records.push(
          assertMessageShape(parsed, { expectAccountId: accountId, expectConversationId: conversationId }),
        );
      } catch {
        // Skip an unreadable message; it must not make the whole history fail.
      }
    }
    records.sort((a, b) => a.seq - b.seq);
    return records;
  }

  async function readMessages(accountId, conversationId, { limit = 50, before } = {}) {
    assertAccountId(accountId);
    if (!isValidConversationId(conversationId)) {
      throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_CONVERSATION_ID, "invalid conversation id");
    }
    const record = await readConversation(accountId, conversationId);
    if (!record) {
      throw new ConversationStoreError(CONVERSATION_ERROR.NOT_FOUND, `conversation not found: ${conversationId}`);
    }
    const all = await readMessageRecords(accountId, conversationId);
    const filtered = before === undefined ? all : all.filter((message) => message.seq < before);
    const page = filtered.slice(Math.max(0, filtered.length - limit));
    return {
      messages: page.map((message) => ({
        messageId: message.messageId,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
        runId: message.runId,
        status: message.status,
        ...(Array.isArray(message.attachmentIds) && message.attachmentIds.length > 0
          ? { attachmentIds: [...message.attachmentIds] }
          : {}),
      })),
      nextCursor: filtered.length > page.length ? page[0]?.seq ?? null : null,
    };
  }

  async function appendMessage({
    accountId,
    conversationId,
    role,
    content,
    runId = null,
    status = "done",
    attachmentIds,
    deliverySegmentIndex,
  }) {
    return withLock(`${accountId}\u0000${conversationId}`, async () => {
      const conversation = await readConversation(accountId, conversationId);
      if (!conversation) {
        throw new ConversationStoreError(CONVERSATION_ERROR.NOT_FOUND, `conversation not found: ${conversationId}`);
      }
      const existing = await readMessageRecords(accountId, conversationId);
      // Compare and append under the same conversation lock. Pre-segmentation
      // receipts have no index and represent only the first segment.
      if (deliverySegmentIndex !== undefined) {
        if (role !== "assistant" || !runId || !Number.isSafeInteger(deliverySegmentIndex) || deliverySegmentIndex < 0) {
          throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_REQUEST, "invalid scheduled delivery segment");
        }
        const prior = existing.find((message) => message.runId === runId && message.role === "assistant"
          && (message.deliverySegmentIndex ?? 0) === deliverySegmentIndex);
        if (prior) return clone(prior);
      }
      const seq = (existing.at(-1)?.seq ?? 0) + 1;
      const record = {
        messageId: generateMessageId({ now: clock() }),
        conversationId,
        accountId,
        role,
        content: typeof content === "string" ? content : "",
        createdAt: clock().toISOString(),
        runId,
        status,
        seq,
        ...(deliverySegmentIndex !== undefined ? { deliverySegmentIndex } : {}),
        ...(attachmentIds !== undefined ? { attachmentIds: validateMessageAttachmentIds(attachmentIds) } : {}),
      };
      assertMessageShape(record, { expectAccountId: accountId, expectConversationId: conversationId });
      await mkdir(messagesDir(accountId, conversationId), { recursive: true });
      await atomicWriteFile(safeJoin(messagesDir(accountId, conversationId), messageFileName(record)), `${JSON.stringify(record)}\n`);
      if (deliverySegmentIndex !== undefined) {
        conversation.turnCount += 1;
        conversation.lastRunId = runId;
        conversation.updatedAt = record.createdAt;
        await writeConversation(conversation);
      }
      return clone(record);
    });
  }

  async function updateMessage(accountId, conversationId, messageId, patch = {}) {
    if (!isValidMessageId(messageId)) {
      throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_MESSAGE_ID, "invalid message id");
    }
    return withLock(`${accountId}\u0000${conversationId}`, async () => {
      const dir = messagesDir(accountId, conversationId);
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
          throw new ConversationStoreError(CONVERSATION_ERROR.NOT_FOUND, `message not found: ${messageId}`);
        }
        throw error;
      }
      const entry = entries.find((candidate) => candidate.isFile() && candidate.name.endsWith(`-${messageId}.json`));
      if (!entry) {
        throw new ConversationStoreError(CONVERSATION_ERROR.NOT_FOUND, `message not found: ${messageId}`);
      }
      const file = safeJoin(dir, entry.name);
      const record = assertMessageShape(JSON.parse(await readFile(file, "utf8")), {
        expectAccountId: accountId,
        expectConversationId: conversationId,
      });
      if (patch.content !== undefined) record.content = String(patch.content);
      if (patch.status !== undefined) {
        if (!Object.values(CONVERSATION_STATUS).includes(patch.status)) {
          throw new ConversationStoreError(CONVERSATION_ERROR.INVALID_REQUEST, "unknown message status");
        }
        record.status = patch.status;
      }
      if (patch.runId !== undefined) record.runId = patch.runId;
      if (patch.attachmentIds !== undefined) {
        record.attachmentIds = validateMessageAttachmentIds(patch.attachmentIds);
      }
      await atomicWriteFile(file, `${JSON.stringify(record)}\n`);
      return clone(record);
    });
  }

  async function deleteMessage(accountId, conversationId, messageId) {
    if (!isValidMessageId(messageId)) return false;
    return withLock(`${accountId}\u0000${conversationId}`, async () => {
      const dir = messagesDir(accountId, conversationId);
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
        throw error;
      }
      const entry = entries.find((candidate) => candidate.isFile() && candidate.name.endsWith(`-${messageId}.json`));
      if (!entry) return false;
      await rm(safeJoin(dir, entry.name), { force: true });
      return true;
    });
  }

  async function findMessagesByRunId(accountId, conversationId, runId) {
    const records = await readMessageRecords(accountId, conversationId);
    return records.filter((message) => message.runId === runId).map(clone);
  }

  /**
   * Count conversations that pinned `modelId` explicitly across every account.
   * Used by model administration to refuse deleting an in-use model instead of
   * silently breaking existing conversations.
   */
  async function countConversationsUsingModel(modelId) {
    if (typeof modelId !== "string" || modelId.length === 0) return 0;
    let accountEntries;
    try {
      accountEntries = await readdir(rootDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return 0;
      throw error;
    }
    let count = 0;
    for (const entry of accountEntries) {
      if (!entry.isDirectory() || !isValidAccountId(entry.name)) continue;
      const records = await listConversations(entry.name);
      count += records.filter((record) => record.modelId === modelId).length;
    }
    return count;
  }

  async function deleteConversation(accountId, conversationId) {
    assertAccountId(accountId);
    if (!isValidConversationId(conversationId)) return { deleted: false, runIds: [] };
    return withLock(`${accountId}\u0000${conversationId}`, async () => {
      const record = await readConversation(accountId, conversationId);
      if (!record) return { deleted: false, runIds: [] };
      const messages = await readMessageRecords(accountId, conversationId);
      const runIds = [...new Set(messages.map((message) => message.runId).filter((runId) => typeof runId === "string"))];
      if (typeof record.activeRunId === "string" && record.activeRunId !== "pending") {
        runIds.push(record.activeRunId);
      }
      await rm(conversationDir(accountId, conversationId), { recursive: true, force: true });
      return { deleted: true, runIds: [...new Set(runIds)] };
    });
  }

  return {
    rootDir,
    now: clock,
    createConversation,
    getConversation,
    listConversations,
    updateConversation,
    readMessages,
    appendMessage,
    updateMessage,
    deleteMessage,
    findMessagesByRunId,
    deleteConversation,
    countConversationsUsingModel,
  };
}
