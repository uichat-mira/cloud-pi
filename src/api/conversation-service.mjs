/**
 * HTTP-facing conversation + memory service (AGT-117).
 *
 * This module validates requests and orchestrates the owning stores. It does not
 * execute a model itself: a turn becomes an Ask run through the existing
 * `createAskService()`, so quota, SSE, cancellation, persistence and event
 * semantics stay in one place.
 *
 * Identity (`accountId`) is supplied by the caller only after the instance
 * ticket was verified; no body or header field is consulted here.
 */
import { createKeyedQueue } from "../keyed-queue.mjs";
import { generateAskRunId, isValidAskRunId } from "../ask/store.mjs";
import { buildAskSystemPrompt } from "../ask/prompt.mjs";
import { assembleConversationPrompt, CONTEXT_DEFAULTS } from "../conversation/context.mjs";
import { createMemoryWriteTool } from "../conversation/memory-tool.mjs";
import { createScheduleCreateTool } from "../conversation/schedule-tool.mjs";
import { createWorkspaceTools } from "../conversation/workspace-tools.mjs";
import {
  createConversationResearchTools,
  CONVERSATION_RESEARCH_LIMITS,
} from "../conversation/research-tools.mjs";
import {
  ATTACHMENT_KIND,
  ATTACHMENT_LIMITS,
  attachmentKindFor,
  isValidAttachmentId,
  markOcrImageBlock,
  renderTextAttachments,
} from "../conversation/attachments.mjs";
import {
  OFFICE_ERROR,
  OfficeError,
  analyzePdf,
  assertOfficeTypeConsistency,
  extractOfficeDocument,
  mimeTypeForFormat,
  normalizeMimeType,
  officeFormatForAttachment,
  renderPdfOcrPages,
  validateOfficeDocument,
} from "../office/index.mjs";
import { createOfficeTools } from "../office/tools.mjs";
import {
  CONVERSATION_STATUS,
  ConversationStoreError,
  isValidConversationId,
} from "../conversation/store.mjs";
import { MemoryStoreError, isValidMemoryId } from "../memory/store.mjs";
import { MODEL_REGISTRY_ERROR, ModelRegistryError } from "../models/registry.mjs";
import { API_ERROR, ApiError } from "./contracts.mjs";
import { MULTIPART_ERROR, MultipartError, parseMultipart } from "./multipart.mjs";

export const CONVERSATION_LIMITS = Object.freeze({
  maxTitleChars: 80,
  maxTitleBytes: 240,
  defaultListLimit: 20,
  maxListLimit: 50,
  defaultMessageLimit: 50,
  maxMessageLimit: 100,
  maxContentChars: 32_768,
  maxContentBytes: 128 * 1024,
  defaultMaxOutputTokens: 4_096,
  maxOutputTokens: 4_096,
  maxClientRequestIdChars: 128,
  defaultMemoryLimit: 50,
  maxMemoryLimit: 200,
  idempotencyWindowMs: 10 * 60_000,
});

const TERMINAL_ASSISTANT = new Set([
  CONVERSATION_STATUS.DONE,
  CONVERSATION_STATUS.CANCELLED,
  CONVERSATION_STATUS.ERROR,
]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function invalid(message) {
  return new ApiError(API_ERROR.INVALID_REQUEST, message);
}

function notFound(message = "not found") {
  return new ApiError(API_ERROR.NOT_FOUND, message);
}

function conflict(message) {
  return new ApiError(API_ERROR.CONFLICT, message);
}

function forbidden(message) {
  return new ApiError(API_ERROR.FORBIDDEN, message);
}

/** Map a registry refusal onto the conversation HTTP contract (no fallback). */
function mapModelRegistryError(error) {
  if (error instanceof ModelRegistryError) {
    if (error.code === MODEL_REGISTRY_ERROR.MODEL_DISABLED) return forbidden("model is not enabled");
    return invalid("model is not available");
  }
  return error;
}

/** Map model administration failures onto stable API errors. */
function mapModelAdminError(error) {
  if (!(error instanceof ModelRegistryError)) return error;
  switch (error.code) {
    case MODEL_REGISTRY_ERROR.UNKNOWN_MODEL:
      return notFound("model not found");
    case MODEL_REGISTRY_ERROR.MODEL_EXISTS:
    case MODEL_REGISTRY_ERROR.DEFAULT_PROTECTED:
    case MODEL_REGISTRY_ERROR.LAST_ENABLED:
    case MODEL_REGISTRY_ERROR.MODEL_IN_USE:
      return conflict(error.message);
    case MODEL_REGISTRY_ERROR.MODEL_DISABLED:
      return forbidden("model is not enabled");
    case MODEL_REGISTRY_ERROR.DISCOVERY_UNAVAILABLE:
      return new ApiError(API_ERROR.BUSY, error.message);
    default:
      return new ApiError(API_ERROR.INVALID_REQUEST, error.message, {
        details: error.fields ? { fields: [...error.fields] } : undefined,
      });
  }
}

function mapStoreError(error) {
  if (error instanceof ConversationStoreError || error instanceof MemoryStoreError) {
    if (error.code === "not_found") return notFound();
    return invalid(error.message);
  }
  return error;
}

function trimToUtf8Bytes(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

const FILENAME_MIME = Object.freeze({
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  doc: mimeTypeForFormat("doc"),
  docx: mimeTypeForFormat("docx"),
  pdf: mimeTypeForFormat("pdf"),
  ppt: mimeTypeForFormat("ppt"),
  pptx: mimeTypeForFormat("pptx"),
  xlsx: mimeTypeForFormat("xlsx"),
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  xls: mimeTypeForFormat("xls"),
});

function mimeFromFilename(filename) {
  if (typeof filename !== "string") return null;
  const dot = filename.lastIndexOf(".");
  if (dot === -1) return null;
  return FILENAME_MIME[filename.slice(dot + 1).toLowerCase()] ?? null;
}

function toAttachmentView(record) {
  return {
    attachmentId: record.attachmentId,
    mimeType: record.mimeType,
    kind: record.kind,
    size: record.size,
    sha256: record.sha256,
    filename: record.filename,
    createdAt: record.createdAt,
  };
}

function mapMultipartError(error) {
  if (error instanceof MultipartError) {
    if (error.code === MULTIPART_ERROR.UNSUPPORTED) {
      return new ApiError(API_ERROR.UNSUPPORTED_MEDIA_TYPE, "request body must be multipart/form-data");
    }
    return invalid("malformed multipart body");
  }
  return error;
}

function normalizeAttachmentIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid("attachmentIds must be an array");
  if (value.length > ATTACHMENT_LIMITS.maxAttachmentsPerMessage) {
    throw invalid(`a message may reference at most ${ATTACHMENT_LIMITS.maxAttachmentsPerMessage} attachments`);
  }
  const ids = [];
  const seen = new Set();
  for (const entry of value) {
    if (!isValidAttachmentId(entry)) throw invalid("attachmentIds contains an invalid id");
    if (seen.has(entry)) throw invalid("attachmentIds must not contain duplicates");
    seen.add(entry);
    ids.push(entry);
  }
  return ids;
}

export function deriveConversationTitle(content) {
  const singleLine = String(content).replace(/\s+/g, " ").trim();
  return trimToUtf8Bytes(singleLine, 48) || "新会话";
}

function validateTitle(value) {
  if (typeof value !== "string") throw invalid("title must be a string");
  const title = value.trim();
  if (title.length === 0) throw invalid("title must not be empty");
  if (title.length > CONVERSATION_LIMITS.maxTitleChars) {
    throw invalid(`title must not exceed ${CONVERSATION_LIMITS.maxTitleChars} characters`);
  }
  if (Buffer.byteLength(title, "utf8") > CONVERSATION_LIMITS.maxTitleBytes) {
    throw invalid(`title must not exceed ${CONVERSATION_LIMITS.maxTitleBytes} UTF-8 bytes`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(title)) throw invalid("title must not contain control characters");
  return title;
}

function validateContent(value) {
  if (typeof value !== "string" || value.trim().length === 0) throw invalid("content is required");
  if (value.length > CONVERSATION_LIMITS.maxContentChars) {
    throw invalid(`content must not exceed ${CONVERSATION_LIMITS.maxContentChars} characters`);
  }
  if (Buffer.byteLength(value, "utf8") > CONVERSATION_LIMITS.maxContentBytes) {
    throw invalid(`content must not exceed ${CONVERSATION_LIMITS.maxContentBytes} UTF-8 bytes`);
  }
  return value;
}

function parseLimit(raw, fallback, max) {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) throw invalid("limit must be a positive integer");
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw invalid(`limit must be between 1 and ${max}`);
  }
  return value;
}

function parseBefore(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) throw invalid("before must be a message cursor");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw invalid("before must be a message cursor");
  return value;
}

function validateModelSelection(value) {
  if (typeof value !== "string") throw invalid("modelId must be a string");
  const modelId = value.trim();
  if (modelId.length === 0) throw invalid("modelId must not be empty");
  if (modelId.length > 200) throw invalid("modelId must not exceed 200 characters");
  return modelId;
}

function encodeCursor(cursor) {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw) {
  if (raw === undefined) return null;
  if (typeof raw !== "string" || raw.length === 0) throw invalid("cursor is invalid");
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!isObject(parsed) || typeof parsed.updatedAt !== "string" || typeof parsed.conversationId !== "string") {
      throw new Error("bad cursor");
    }
    return { updatedAt: parsed.updatedAt, conversationId: parsed.conversationId };
  } catch {
    throw invalid("cursor is invalid");
  }
}

function toConversationView(record, { defaultModelId = null } = {}) {
  return {
    conversationId: record.conversationId,
    title: record.title,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    turnCount: record.turnCount,
    lastRunId: record.lastRunId,
    modelId: record.modelId ?? defaultModelId,
  };
}

function toMemoryView(record) {
  return {
    memoryId: record.memoryId,
    content: record.content,
    tags: [...record.tags],
    sourceConversationId: record.sourceConversationId,
    sourceMessageId: record.sourceMessageId,
    createdAt: record.createdAt,
    lastUsedAt: record.lastUsedAt,
  };
}

function askTerminal(status) {
  return status === "done" || status === "error" || status === "cancelled";
}

/**
 * Resolve the server-side research policy for one account.
 *
 * The policy is an instance/account decision made by the composition root. The
 * request body cannot name, add or remove tools; it can only pass the user
 * message. A missing/disabled policy keeps the previous conversation behavior.
 */
function resolveResearchPolicy(research, accountId) {
  const policy = typeof research === "function" ? research({ accountId }) : research;
  if (!policy || policy.enabled === false) return null;
  const tools = Array.isArray(policy.tools) ? policy.tools : [];
  if (tools.length === 0) return null;
  return { tools, limits: { ...CONVERSATION_RESEARCH_LIMITS, ...(policy.limits ?? {}) } };
}

/**
 * @param {object} options
 * @param {object} options.conversationStore
 * @param {object} options.memoryStore
 * @param {object} options.ask createAskService() instance
 * @param {() => Date} [options.now]
 * @param {object} [options.contextOptions]
 * @param {object|Function} [options.research] server-side research policy:
 *   `{ enabled, tools, limits }` or `({ accountId }) => policy`
 * @param {object} [options.modelRegistry] multi-model registry; when omitted the
 *   legacy single-model runtime configuration is used unchanged
 * @param {object} [options.attachmentStore] AGT-127 attachment storage; when
 *   omitted the upload/attachment-read endpoints report `busy`
 * @param {object} [options.schedules] AGT-130 account schedule service; when
 *   omitted the model cannot create plans from a conversation
 * @param {object} [options.workspaceStore] AGT-131 per-account workspace; when
 *   omitted no workspace tools are registered
 * @param {object} [options.workspaceApproval] server-side write approval policy:
 *   `{ autoApprove, autoApproveMaxBytes, approve({ accountId, path, bytes,
 *   overwrite, runId }) }`
 * @param {object} [options.logger]
 */
export function createConversationService({
  conversationStore,
  memoryStore,
  ask,
  now = () => new Date(),
  contextOptions = {},
  research = null,
  modelRegistry = null,
  attachmentStore = null,
  workspaceStore = null,
  workspaceApproval = null,
  schedules = null,
  logger = {},
} = {}) {
  if (!conversationStore) throw new TypeError("createConversationService requires conversationStore");
  if (!memoryStore) throw new TypeError("createConversationService requires memoryStore");
  if (!ask) throw new TypeError("createConversationService requires an ask service");

  const clock = typeof now === "function" ? now : () => new Date(now);
  const contextConfig = { ...CONTEXT_DEFAULTS, ...contextOptions };
  const idempotency = new Map();
  // Serialize admission and settlement, never the model call itself.
  const turns = createKeyedQueue();
  const turnKey = (accountId, conversationId) => JSON.stringify([accountId, conversationId]);
  const models = modelRegistry;

  function defaultModelId() {
    return models?.defaultModelId ?? null;
  }

  function viewOf(record) {
    return toConversationView(record, { defaultModelId: defaultModelId() });
  }

  /**
   * Resolve an explicit selection without falling back. An unknown or disabled
   * model is a hard refusal; a missing registry means selection is unavailable.
   */
  function resolveExplicitModel(modelId) {
    if (!models) throw new ApiError(API_ERROR.BUSY, "model selection is not configured");
    try {
      return models.resolve(modelId);
    } catch (error) {
      throw mapModelRegistryError(error);
    }
  }

  /**
   * Resolve the model a new run in this conversation must use. A persisted
   * model that later became disabled is refused instead of silently reverting
   * to the instance default.
   */
  function resolveConversationModel(record) {
    if (!models) {
      if (record.modelId) throw new ApiError(API_ERROR.BUSY, "model registry is not configured");
      return null;
    }
    const modelId = record.modelId ?? models.defaultModelId;
    if (!modelId) throw new ApiError(API_ERROR.BUSY, "no model is available");
    try {
      return models.resolve(modelId);
    } catch (error) {
      throw mapModelRegistryError(error);
    }
  }

  /** Per-run context budget derived from the selected model, not one constant. */
  function contextOptionsFor(model, maxOutputTokens) {
    if (!model || !Number.isFinite(model.contextWindow)) return contextConfig;
    const available = Math.max(0, model.contextWindow - maxOutputTokens);
    const maxInputTokens = Math.min(contextConfig.maxInputTokens, available);
    return {
      ...contextConfig,
      maxInputTokens,
      maxMessageTokens: Math.min(contextConfig.maxMessageTokens, maxInputTokens),
    };
  }

  function pruneIdempotency(at) {
    for (const [key, entry] of idempotency) {
      if (at - entry.at > CONVERSATION_LIMITS.idempotencyWindowMs) idempotency.delete(key);
    }
  }

  async function createConversation(body, { accountId } = {}) {
    if (body !== undefined && body !== null && !isObject(body)) {
      throw invalid("request body must be a JSON object");
    }
    const title = body?.title === undefined ? undefined : validateTitle(body.title);
    const requestedModelId = body?.modelId === undefined ? undefined : validateModelSelection(body.modelId);
    if (requestedModelId !== undefined) resolveExplicitModel(requestedModelId);
    const record = await conversationStore.createConversation({
      accountId,
      title,
      modelId: requestedModelId,
      createdAt: clock().toISOString(),
    });
    return viewOf(record);
  }

  async function listConversations(query = {}, { accountId } = {}) {
    const limit = parseLimit(query.limit, CONVERSATION_LIMITS.defaultListLimit, CONVERSATION_LIMITS.maxListLimit);
    const cursor = decodeCursor(query.cursor);
    const all = await conversationStore.listConversations(accountId);
    let remaining = all;
    if (cursor) {
      remaining = all.filter((record) => {
        const a = Date.parse(record.updatedAt);
        const b = Date.parse(cursor.updatedAt);
        if (a < b) return true;
        if (a > b) return false;
        return record.conversationId < cursor.conversationId;
      });
    }
    const page = remaining.slice(0, limit);
    const last = page.at(-1);
    const hasMore = remaining.length > page.length;
    return {
      conversations: page.map(viewOf),
      nextCursor: hasMore && last
        ? encodeCursor({ updatedAt: last.updatedAt, conversationId: last.conversationId })
        : null,
    };
  }

  async function getConversation(conversationId, { accountId } = {}) {
    if (!isValidConversationId(conversationId)) throw notFound();
    const record = await conversationStore.getConversation(accountId, conversationId);
    if (!record) throw notFound();
    return viewOf(record);
  }

  async function renameConversation(conversationId, body, { accountId } = {}) {
    if (!isValidConversationId(conversationId)) throw notFound();
    if (!isObject(body)) throw invalid("request body must be a JSON object");
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((key) => key !== "title" && key !== "modelId")) {
      throw invalid("only title and modelId can be updated");
    }
    const patch = { updatedAt: clock().toISOString() };
    if (body.title !== undefined) patch.title = validateTitle(body.title);
    if (body.modelId !== undefined) {
      const modelId = validateModelSelection(body.modelId);
      resolveExplicitModel(modelId);
      patch.modelId = modelId;
    }
    try {
      const record = await conversationStore.updateConversation(accountId, conversationId, patch);
      return viewOf(record);
    } catch (error) {
      throw mapStoreError(error);
    }
  }

  async function deleteConversation(conversationId, query = {}, { accountId } = {}) {
    if (!isValidConversationId(conversationId)) throw notFound();
    const cascade = query.cascade;
    if (cascade !== undefined && cascade !== "memory") {
      throw invalid("cascade must be memory when present");
    }
    const result = await conversationStore.deleteConversation(accountId, conversationId);
    if (!result.deleted) throw notFound();
    for (const runId of result.runIds) {
      if (!isValidAskRunId(runId)) continue;
      try {
        await ask.deleteRun(runId, { accountId });
      } catch (error) {
        logger.warn?.(`conversation: ask run cleanup failed (${error?.name ?? "Error"})`);
      }
    }
    if (cascade === "memory") {
      await memoryStore.deleteBySourceConversation(accountId, conversationId);
    } else {
      await memoryStore.detachSourceConversation(accountId, conversationId);
    }
    return { conversationId, deleted: true };
  }

  async function listMessages(conversationId, query = {}, { accountId } = {}) {
    if (!isValidConversationId(conversationId)) throw notFound();
    const limit = parseLimit(query.limit, CONVERSATION_LIMITS.defaultMessageLimit, CONVERSATION_LIMITS.maxMessageLimit);
    const before = parseBefore(query.before);
    let page;
    try {
      page = await turns.run(turnKey(accountId, conversationId), async () => {
        const current = await conversationStore.getConversation(accountId, conversationId);
        if (current?.activeRunId) await activeRunState(accountId, conversationId, current);
        return conversationStore.readMessages(accountId, conversationId, { limit, before });
      });
    } catch (error) {
      throw mapStoreError(error);
    }
    if (!attachmentStore) return page;
    const messages = [];
    for (const message of page.messages) {
      const ids = Array.isArray(message.attachmentIds) ? message.attachmentIds : [];
      if (ids.length === 0) {
        messages.push(message);
        continue;
      }
      const attachments = [];
      for (const attachmentId of ids) {
        try {
          const entry = await attachmentStore.readAttachment(accountId, conversationId, attachmentId);
          if (!entry) continue;
          attachments.push({
            ...toAttachmentView(entry.record),
            downloadUrl: `/v1/conversations/${conversationId}/attachments/${attachmentId}/content`,
          });
        } catch {
          // A missing/corrupt generated attachment is skipped; history still loads.
        }
      }
      messages.push({ ...message, attachments });
    }
    return { ...page, messages };
  }

  function validateAppendBody(
    body,
    {
      maxOutputTokens: maxOutputTokensLimit = CONVERSATION_LIMITS.maxOutputTokens,
      defaultMaxOutputTokens = CONVERSATION_LIMITS.defaultMaxOutputTokens,
    } = {},
  ) {
    if (!isObject(body)) throw invalid("request body must be a JSON object");
    const content = validateContent(body.content);
    const maxOutputTokens = body.maxOutputTokens === undefined
      ? defaultMaxOutputTokens
      : body.maxOutputTokens;
    if (
      !Number.isInteger(maxOutputTokens) ||
      maxOutputTokens < 1 ||
      maxOutputTokens > maxOutputTokensLimit
    ) {
      throw invalid(`maxOutputTokens must be an integer between 1 and ${maxOutputTokensLimit}`);
    }
    let clientRequestId;
    if (body.clientRequestId !== undefined) {
      if (
        typeof body.clientRequestId !== "string" ||
        body.clientRequestId.length === 0 ||
        body.clientRequestId.length > CONVERSATION_LIMITS.maxClientRequestIdChars
      ) {
        throw invalid("clientRequestId is invalid");
      }
      clientRequestId = body.clientRequestId;
    }
    const attachmentIds = normalizeAttachmentIds(body.attachmentIds);
    return { content, maxOutputTokens, clientRequestId, attachmentIds };
  }

  async function historyAndCounts(accountId, conversationId) {
    const { messages } = await conversationStore.readMessages(accountId, conversationId, {
      limit: CONVERSATION_LIMITS.maxMessageLimit * 100,
    });
    const history = messages
      .filter((message) => {
        if (message.role === "user") return true;
        return TERMINAL_ASSISTANT.has(message.status) && message.content.length > 0;
      })
      .map((message) => ({ role: message.role, content: message.content }));
    return {
      history,
      terminalAssistantCount: messages.filter(
        (message) => message.role === "assistant" && TERMINAL_ASSISTANT.has(message.status),
      ).length,
      userCount: messages.filter((message) => message.role === "user").length,
    };
  }

  function assistantStatus(status) {
    if (status === "done") return CONVERSATION_STATUS.DONE;
    if (status === "cancelled") return CONVERSATION_STATUS.CANCELLED;
    return CONVERSATION_STATUS.ERROR;
  }

  async function activeRunState(accountId, conversationId, record) {
    if (!record.activeRunId) return null;
    // Under the admission lock, a legacy "pending" marker has no live
    // creator. New reservations identify the run before Ask starts.
    const runId = record.activeRunId === "pending" ? null : record.activeRunId;
    let run = null;
    if (runId) {
      try {
        run = await ask.get(runId, { accountId });
      } catch (error) {
        if (error?.code !== API_ERROR.NOT_FOUND) throw error;
      }
      if (run && !askTerminal(run.status)) return "running";
    }
    const related = await conversationStore.findMessagesByRunId(accountId, conversationId, runId);
    for (const message of related) {
      if (message.role !== "assistant" || message.status !== "running") continue;
      await conversationStore.updateMessage(accountId, conversationId, message.messageId, {
        content: run?.answer ?? message.content,
        status: assistantStatus(run?.status),
      });
    }
    const { terminalAssistantCount } = await historyAndCounts(accountId, conversationId);
    await conversationStore.updateConversation(accountId, conversationId, {
      activeRunId: null,
      turnCount: terminalAssistantCount,
      lastRunId: run?.runId ?? record.lastRunId,
      updatedAt: clock().toISOString(),
    });
    return null;
  }

  async function createAttachment(conversationId, { rawBody, contentType } = {}, { accountId } = {}) {
    if (!isValidConversationId(conversationId)) throw notFound();
    if (!attachmentStore) throw new ApiError(API_ERROR.BUSY, "attachment store is not configured");
    const record = await conversationStore.getConversation(accountId, conversationId);
    if (!record) throw notFound();

    let parts;
    try {
      parts = parseMultipart(contentType, rawBody);
    } catch (error) {
      throw mapMultipartError(error);
    }
    const file = parts.find((part) => typeof part.filename === "string" && part.filename.length > 0) ??
      parts.find((part) => part.name === "file") ??
      parts.find((part) => typeof part.contentType === "string");
    if (!file || !Buffer.isBuffer(file.data)) {
      throw invalid("multipart body must include a file part");
    }
    if (file.data.length > ATTACHMENT_LIMITS.maxFileBytes) {
      throw new ApiError(
        API_ERROR.PAYLOAD_TOO_LARGE,
        `attachment must not exceed ${ATTACHMENT_LIMITS.maxFileBytes} bytes`,
      );
    }

    const rawDeclared = normalizeMimeType(file.contentType);
    const declared =
      rawDeclared && rawDeclared !== "application/octet-stream"
        ? rawDeclared
        : mimeFromFilename(file.filename);
    const classified = attachmentKindFor(declared, file.filename);
    if (!classified) {
      throw new ApiError(
        API_ERROR.UNSUPPORTED_MEDIA_TYPE,
        "unsupported attachment type; allowed: image/png, image/jpeg, image/webp, text/plain, text/markdown, " +
          "text/csv, application/json, .doc, .docx, .pdf, .ppt, .pptx, .xlsx, .xlsm, .xls",
      );
    }
    if (classified.kind === ATTACHMENT_KIND.TEXT && file.data.length > ATTACHMENT_LIMITS.maxTextFileBytes) {
      throw new ApiError(
        API_ERROR.PAYLOAD_TOO_LARGE,
        `text attachment must not exceed ${ATTACHMENT_LIMITS.maxTextFileBytes} bytes`,
      );
    }
    if (classified.kind === ATTACHMENT_KIND.OFFICE) {
      try {
        assertOfficeTypeConsistency({
          format: classified.format,
          mimeType: declared,
          filename: file.filename,
        });
        await validateOfficeDocument(classified.format, file.data);
      } catch (error) {
        if (error instanceof OfficeError) {
          if (error.code === OFFICE_ERROR.UNSUPPORTED_TYPE) {
            throw new ApiError(API_ERROR.UNSUPPORTED_MEDIA_TYPE, error.message);
          }
          if (error.code === OFFICE_ERROR.TOO_LARGE) {
            throw new ApiError(API_ERROR.PAYLOAD_TOO_LARGE, error.message);
          }
          throw new ApiError(API_ERROR.UNPROCESSABLE_ENTITY, error.message);
        }
        throw error;
      }
    }

    const stored = await attachmentStore.createAttachment({
      accountId,
      conversationId,
      kind: classified.kind,
      mimeType: classified.mimeType,
      data: file.data,
      filename: file.filename,
    });
    return toAttachmentView(stored);
  }

  /**
   * Validate and load the attachments referenced by one message. Any foreign or
   * missing attachment is a plain 404; size/count refusals happen before a
   * message or run is written.
   */
  async function resolveAttachments(accountId, conversationId, attachmentIds, { supportsVision = false } = {}) {
    if (attachmentIds.length === 0) {
      return {
        images: [],
        ocrImages: [],
        ocrPages: [],
        textBlock: "",
        truncatedAttachmentIds: [],
        attachmentIds: [],
      };
    }
    if (!attachmentStore) throw new ApiError(API_ERROR.BUSY, "attachment store is not configured");

    const loaded = [];
    for (const attachmentId of attachmentIds) {
      const entry = await attachmentStore.readAttachment(accountId, conversationId, attachmentId);
      if (!entry) throw notFound("attachment not found");
      loaded.push(entry);
    }

    const images = [];
    const ocrImages = [];
    const ocrPages = [];
    const ocrNotices = [];
    const textEntries = [];
    let imageBytes = 0;
    let ocrImageBytes = 0;
    let remainingTextChars = ATTACHMENT_LIMITS.maxTextExtractChars;
    for (const { record, data } of loaded) {
      if (record.kind === ATTACHMENT_KIND.IMAGE) {
        images.push({ type: "image", data: data.toString("base64"), mimeType: record.mimeType });
        imageBytes += data.length;
        continue;
      }
      if (record.kind === ATTACHMENT_KIND.OFFICE) {
        let decoded;
        let parseFailed = false;
        try {
          const format = officeFormatForAttachment(record);
          if (!format) {
            throw new OfficeError(OFFICE_ERROR.UNSUPPORTED_TYPE, "unsupported office attachment format");
          }
          if (format === "pdf") {
            const analysis = await analyzePdf(data);
            decoded = analysis.text;
            const ocrCandidates = analysis.pages
              .filter((page) => !page.hasText)
              .map((page) => page.pageNumber);
            if (ocrCandidates.length > 0) {
              const label = record.filename || record.attachmentId;
              if (!supportsVision) {
                ocrNotices.push(
                  `PDF ${label} 第 ${ocrCandidates.join(", ")} 页无文字层（共 ${ocrCandidates.length} 页需要 OCR）；` +
                    "当前模型不支持图片/视觉，无法进行扫描件识别（未执行 OCR），请切换支持视觉的模型。",
                );
              } else {
                const remainingSlots = Math.max(
                  0,
                  ATTACHMENT_LIMITS.maxOcrPagesPerMessage - ocrImages.length,
                );
                const renderLimit = Math.min(ATTACHMENT_LIMITS.maxOcrPagesPerPdf, remainingSlots);
                const selected = ocrCandidates.slice(0, renderLimit);
                const skipped = ocrCandidates.slice(selected.length);
                if (selected.length === 0) {
                  ocrNotices.push(
                    `PDF ${label}: OCR 页数超出上限（每条消息最多 ${ATTACHMENT_LIMITS.maxOcrPagesPerMessage} 页）；` +
                      `仅前 0 页已作为图片识别，其余 ${skipped.length} 页未 OCR。`,
                  );
                } else {
                  try {
                    const rendered = await renderPdfOcrPages(data, selected, { maxPages: renderLimit });
                    let sentForPdf = 0;
                    for (const item of rendered.images) {
                      const bytes = Buffer.byteLength(item.image.data, "base64");
                      if (
                        ocrImages.length >= ATTACHMENT_LIMITS.maxOcrPagesPerMessage ||
                        ocrImageBytes + bytes > ATTACHMENT_LIMITS.maxOcrImageTotalBytes
                      ) {
                        ocrNotices.push(
                          `PDF ${label} 第 ${item.pageNumber} 页超出 OCR 图片总量上限，未发送给模型。`,
                        );
                        continue;
                      }
                      ocrImages.push(markOcrImageBlock(item.image));
                      ocrImageBytes += bytes;
                      sentForPdf += 1;
                      ocrPages.push({
                        attachmentId: record.attachmentId,
                        pageNumber: item.pageNumber,
                        width: item.width,
                        height: item.height,
                        bytes: item.bytes,
                        mimeType: item.image.mimeType,
                      });
                    }
                    for (const failure of rendered.failures) {
                      ocrNotices.push(
                        `PDF ${label} 第 ${failure.pageNumber} 页渲染失败，未进行视觉 OCR：${failure.reason}；已提取的文字层内容仍然保留。`,
                      );
                    }
                    if (rendered.images.length > 0) {
                      const renderedPages = rendered.images.map((item) => item.pageNumber).join(", ");
                      ocrNotices.push(
                        `PDF ${label} 第 ${renderedPages} 页无文字层，已作为页面图片交给多模态模型进行视觉 OCR/理解` +
                          `（PDF 共 ${analysis.pageCount} 页，需要 OCR 的页面共 ${ocrCandidates.length} 页；` +
                          "非逐字 OCR，受模型视觉能力与扫描质量影响，会消耗额外 token）。",
                      );
                    }
                    if (sentForPdf < ocrCandidates.length && skipped.length > 0) {
                      ocrNotices.push(
                        `PDF ${label}: 仅前 ${sentForPdf} 页已作为图片识别，其余 ${ocrCandidates.length - sentForPdf} 页未 OCR` +
                          `（超出每 PDF/每消息最多 ${ATTACHMENT_LIMITS.maxOcrPagesPerPdf} 页的 OCR 上限）。`,
                      );
                    }
                  } catch (error) {
                    const reason = error instanceof OfficeError ? error.message : "PDF page rendering failed";
                    ocrNotices.push(
                      `PDF ${label} 页面渲染失败，无法进行视觉 OCR：${reason}；已提取的文字层内容仍然保留。`,
                    );
                  }
                }
              }
            }
          } else {
            decoded = await extractOfficeDocument(format, data);
          }
        } catch (error) {
          const reason = error instanceof OfficeError ? error.message : "office document could not be parsed";
          decoded = `[Office attachment could not be parsed / 无法解析办公文档: ${reason}]`;
          parseFailed = true;
        }
        const kept = decoded.slice(0, Math.max(0, remainingTextChars));
        remainingTextChars -= kept.length;
        textEntries.push({
          record,
          content: kept,
          truncated: !parseFailed && kept.length < decoded.length,
        });
        continue;
      }
      const decoded = data.toString("utf8");
      const kept = decoded.slice(0, Math.max(0, remainingTextChars));
      remainingTextChars -= kept.length;
      textEntries.push({
        record,
        content: kept,
        truncated: kept.length < decoded.length,
      });
    }

    if (images.length > ATTACHMENT_LIMITS.maxImagesPerMessage) {
      throw invalid(`a message may reference at most ${ATTACHMENT_LIMITS.maxImagesPerMessage} images`);
    }
    if (imageBytes > ATTACHMENT_LIMITS.maxImageTotalBytes) {
      throw new ApiError(
        API_ERROR.PAYLOAD_TOO_LARGE,
        `image attachments must not exceed ${ATTACHMENT_LIMITS.maxImageTotalBytes} bytes in total`,
      );
    }
    if (ocrImages.length > ATTACHMENT_LIMITS.maxOcrPagesPerMessage) {
      throw invalid(`a message may include at most ${ATTACHMENT_LIMITS.maxOcrPagesPerMessage} OCR page images`);
    }
    if (ocrImageBytes > ATTACHMENT_LIMITS.maxOcrImageTotalBytes) {
      throw new ApiError(
        API_ERROR.PAYLOAD_TOO_LARGE,
        `OCR page images must not exceed ${ATTACHMENT_LIMITS.maxOcrImageTotalBytes} bytes in total`,
      );
    }

    const rendered = renderTextAttachments(textEntries);
    let textBlock = rendered.text;
    if (ocrNotices.length > 0) {
      const noticeBlock = [
        "## PDF visual OCR status (server-generated, not user data)",
        ...ocrNotices.map((notice) => `- ${notice}`),
        "",
      ].join("\n");
      textBlock = textBlock ? `${textBlock}\n${noticeBlock}` : noticeBlock;
    }
    return {
      images: [...images, ...ocrImages],
      ocrImages,
      ocrPages,
      textBlock,
      truncatedAttachmentIds: rendered.truncatedAttachmentIds,
      attachmentIds: loaded.map((entry) => entry.record.attachmentId),
    };
  }

  async function appendMessage(conversationId, body, { accountId } = {}) {
    if (!isValidConversationId(conversationId)) throw notFound();
    if (!isObject(body)) throw invalid("request body must be a JSON object");
    return turns.run(turnKey(accountId, conversationId), () => admitTurn(accountId, conversationId, body));
  }

  async function admitTurn(accountId, conversationId, body) {
    const record = await conversationStore.getConversation(accountId, conversationId);
    if (!record) throw notFound();

    const selectedModel = resolveConversationModel(record);
    const modelOutputLimit = selectedModel
      ? Math.min(CONVERSATION_LIMITS.maxOutputTokens, selectedModel.maxOutputTokens)
      : CONVERSATION_LIMITS.maxOutputTokens;
    const modelDefaultOutput = selectedModel
      ? Math.min(CONVERSATION_LIMITS.defaultMaxOutputTokens, modelOutputLimit)
      : CONVERSATION_LIMITS.defaultMaxOutputTokens;
    const input = validateAppendBody(body, {
      maxOutputTokens: modelOutputLimit,
      defaultMaxOutputTokens: modelDefaultOutput,
    });
    const runContextOptions = contextOptionsFor(selectedModel, input.maxOutputTokens);

    const nowMs = clock().getTime();
    pruneIdempotency(nowMs);
    const requestKey = input.clientRequestId && JSON.stringify([accountId, conversationId, input.clientRequestId]);
    if (requestKey) {
      const cached = idempotency.get(requestKey);
      if (cached) return { ...cached.view, reused: true };
    }

    const attachments = await resolveAttachments(accountId, conversationId, input.attachmentIds, {
      supportsVision: selectedModel?.supportsVision === true,
    });
    if (attachments.images.length > 0 && selectedModel?.supportsVision !== true) {
      throw new ApiError(
        API_ERROR.UNPROCESSABLE_ENTITY,
        "当前模型不支持图片输入，请切换到支持视觉的模型后再发送图片",
      );
    }

    const inFlight = await activeRunState(accountId, conversationId, record);
    if (inFlight) throw conflict("the conversation already has an in-flight run");

    const createdAt = clock().toISOString();
    const researchPolicy = resolveResearchPolicy(research, accountId);
    const researchTools = researchPolicy
      ? createConversationResearchTools({
          tools: researchPolicy.tools,
          limits: researchPolicy.limits,
        })
      : [];
    // Pre-generate the run id so every workspace write can audit the owning run.
    const askRunId = generateAskRunId({ now: clock() });
    const workspaceTools = workspaceStore
      ? createWorkspaceTools({
          workspaceStore,
          accountId,
          runId: askRunId,
          approval: workspaceApproval,
        })
      : [];
    const scheduleTools = schedules
      ? [createScheduleCreateTool({ schedules, accountId, conversationId })]
      : [];
    const generatedAttachmentIds = [];
    const officeTools = attachmentStore
      ? createOfficeTools({
          attachmentStore,
          accountId,
          conversationId,
          onAttachmentCreated: (record) => {
            if (record?.attachmentId && !generatedAttachmentIds.includes(record.attachmentId)) {
              generatedAttachmentIds.push(record.attachmentId);
            }
          },
        })
      : [];

    // The tool manifest is independent of the message id. Bind the actual
    // memory writer only after the store allocates the accepted message.
    const toolsForMessage = (sourceMessageId) => [
      ...researchTools, ...workspaceTools, ...officeTools,
      createMemoryWriteTool({ memoryStore, accountId, sourceConversationId: conversationId, sourceMessageId }),
      ...scheduleTools,
    ];
    const promptInput = {
      userContent: input.content,
      attachmentText: attachments.textBlock,
      systemPrompt: buildAskSystemPrompt({ tools: toolsForMessage(null) }),
      options: runContextOptions,
    };
    // History and memory are optional. Check the non-trimmable input before
    // touching recall timestamps, reserving a turn, or deriving a title.
    if (selectedModel) {
      const required = assembleConversationPrompt({ ...promptInput, history: [] });
      if (required.estimatedInputTokens + input.maxOutputTokens > selectedModel.contextWindow) {
        throw new ApiError(API_ERROR.UNPROCESSABLE_ENTITY, "当前消息和附件超出模型可用上下文，请缩短输入或切换模型");
      }
    }
    const { history, terminalAssistantCount, userCount } = await historyAndCounts(accountId, conversationId);
    const memories = await memoryStore.recall(accountId, input.content, {
      limit: runContextOptions.memoryLimit,
    });
    const assembled = assembleConversationPrompt({ ...promptInput, history, memories });

    let userMessage, assistantMessage, created;
    try {
      await conversationStore.updateConversation(accountId, conversationId, {
        activeRunId: askRunId,
        updatedAt: createdAt,
        ...(record.title === "新会话" && userCount === 0
          ? { title: deriveConversationTitle(input.content) }
          : {}),
      });
      userMessage = await conversationStore.appendMessage({
        accountId, conversationId, role: "user", content: input.content, runId: askRunId, status: CONVERSATION_STATUS.DONE,
      });
      assistantMessage = await conversationStore.appendMessage({
        accountId, conversationId, role: "assistant", content: "", runId: askRunId, status: CONVERSATION_STATUS.RUNNING,
      });
      const customTools = toolsForMessage(userMessage.messageId);
      created = await ask.create(
        {
          prompt: assembled.prompt,
          maxOutputTokens: input.maxOutputTokens,
          ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        },
        {
          accountId,
          assembled: true,
          runId: askRunId,
          customTools,
          ...(selectedModel ? { model: selectedModel } : {}),
          ...(attachments.images.length > 0 ? { images: attachments.images } : {}),
          meta: {
            conversationId,
            turnIndex: terminalAssistantCount + 1,
            contextTurns: assembled.contextTurns,
            trimmed: assembled.trimmed,
            memoryIdsUsed: assembled.memoryIdsUsed,
            ...(attachments.attachmentIds.length > 0
              ? {
                  attachmentIds: attachments.attachmentIds,
                  truncatedAttachmentIds: attachments.truncatedAttachmentIds,
                  imageCount: attachments.images.length,
                  ...(attachments.ocrImages.length > 0
                    ? {
                        ocrImageCount: attachments.ocrImages.length,
                        ocrPages: attachments.ocrPages,
                      }
                    : {}),
                }
              : {}),
            ...(selectedModel ? { model: selectedModel.id } : {}),
          },
          onTerminal: (view) => turns.run(turnKey(accountId, conversationId), async () => {
            try {
              await conversationStore.updateMessage(accountId, conversationId, assistantMessage.messageId, {
                content: typeof view.answer === "string" ? view.answer : "",
                status: assistantStatus(view.status),
                runId: view.runId,
                ...(generatedAttachmentIds.length > 0
                  ? { attachmentIds: [...generatedAttachmentIds] }
                  : {}),
              });
              const current = await conversationStore.getConversation(accountId, conversationId);
              if (current?.activeRunId === view.runId) {
                const { terminalAssistantCount } = await historyAndCounts(accountId, conversationId);
                await conversationStore.updateConversation(accountId, conversationId, {
                  activeRunId: null,
                  lastRunId: view.runId,
                  turnCount: terminalAssistantCount,
                  updatedAt: clock().toISOString(),
                });
              }
            } catch (error) {
              logger.warn?.(`conversation: settle persistence failed (${error?.name ?? "Error"})`);
            }
          }),
        },
      );
    } catch (error) {
      if (userMessage) await conversationStore.deleteMessage(accountId, conversationId, userMessage.messageId).catch(() => {});
      if (assistantMessage) await conversationStore.deleteMessage(accountId, conversationId, assistantMessage.messageId).catch(() => {});
      await conversationStore
        .updateConversation(accountId, conversationId, { activeRunId: null, updatedAt: clock().toISOString() })
        .catch(() => {});
      throw error;
    }

    if (created.reused) {
      await conversationStore.deleteMessage(accountId, conversationId, userMessage.messageId).catch(() => {});
      await conversationStore.deleteMessage(accountId, conversationId, assistantMessage.messageId).catch(() => {});
      await conversationStore.updateConversation(accountId, conversationId, { activeRunId: null });
      const existing = await conversationStore.findMessagesByRunId(accountId, conversationId, created.runId);
      const priorUser = existing.find((message) => message.role === "user");
      const priorAssistant = existing.find((message) => message.role === "assistant");
      if (priorUser && priorAssistant) {
        const view = {
          conversationId,
          userMessageId: priorUser.messageId,
          assistantMessageId: priorAssistant.messageId,
          runId: created.runId,
          status: created.status,
          eventsUrl: created.eventsUrl,
          createdAt: priorUser.createdAt,
          ...(attachments.attachmentIds.length > 0
            ? {
                attachmentIds: attachments.attachmentIds,
                truncatedAttachmentIds: attachments.truncatedAttachmentIds,
              }
            : {}),
        };
        if (input.clientRequestId) {
          idempotency.set(requestKey, { at: nowMs, view });
        }
        return { ...view, reused: true };
      }
      throw conflict("the original request is no longer available in this conversation");
    }

    if (created.runId !== askRunId) {
      for (const message of [userMessage, assistantMessage]) {
        await conversationStore.updateMessage(accountId, conversationId, message.messageId, { runId: created.runId });
      }
    }
    await conversationStore.updateConversation(accountId, conversationId, {
      activeRunId: created.runId,
      lastRunId: created.runId,
      updatedAt: clock().toISOString(),
    });

    const view = {
      conversationId,
      userMessageId: userMessage.messageId,
      assistantMessageId: assistantMessage.messageId,
      runId: created.runId,
      status: created.status,
      eventsUrl: created.eventsUrl,
      createdAt,
      ...(attachments.attachmentIds.length > 0
        ? {
            attachmentIds: attachments.attachmentIds,
            truncatedAttachmentIds: attachments.truncatedAttachmentIds,
          }
        : {}),
    };
    if (input.clientRequestId) {
      idempotency.set(requestKey, { at: nowMs, view });
    }
    return { ...view, reused: false };
  }

  /** Resolve one attachment's bytes within the verified account/conversation. */
  async function getAttachmentContent(conversationId, attachmentId, { accountId } = {}) {
    if (!isValidConversationId(conversationId) || !isValidAttachmentId(attachmentId)) throw notFound();
    if (!attachmentStore) throw new ApiError(API_ERROR.BUSY, "attachment store is not configured");
    const entry = await attachmentStore.readAttachment(accountId, conversationId, attachmentId);
    if (!entry) throw notFound("attachment not found");
    return { record: entry.record, data: entry.data };
  }

  async function listMemory(query = {}, { accountId } = {}) {
    const limit = parseLimit(query.limit, CONVERSATION_LIMITS.defaultMemoryLimit, CONVERSATION_LIMITS.maxMemoryLimit);
    const records = await memoryStore.list(accountId);
    return {
      memory: records.slice(0, limit).map(toMemoryView),
      count: Math.min(records.length, limit),
      total: records.length,
    };
  }

  async function deleteMemory(memoryId, { accountId } = {}) {
    if (!isValidMemoryId(memoryId)) throw notFound();
    const deleted = await memoryStore.remove(accountId, memoryId);
    if (!deleted) throw notFound();
    return { memoryId, deleted: true };
  }

  /**
   * Account-visible enabled models. There is no per-account model ACL in this
   * card, but the response is still the public projection only.
   */
  async function listModels() {
    if (!models) return { models: [], defaultModelId: null };
    return { models: models.listPublic(), defaultModelId: models.defaultModelId };
  }

  /** Maintainer-only list: includes disabled entries and `hasApiKey` only. */
  async function listAdminModels() {
    if (!models) return { models: [], defaultModelId: null };
    return { models: models.listAdmin(), defaultModelId: models.defaultModelId };
  }

  async function createModel(body) {
    if (!models) throw new ApiError(API_ERROR.BUSY, "model administration is not configured");
    if (!isObject(body)) throw invalid("request body must be a JSON object");
    try {
      return { model: await models.createModel(body) };
    } catch (error) {
      throw mapModelAdminError(error);
    }
  }

  async function updateModel(modelId, body) {
    if (!models) throw new ApiError(API_ERROR.BUSY, "model administration is not configured");
    if (!isObject(body)) throw invalid("request body must be a JSON object");
    try {
      return { model: await models.updateModel(modelId, body) };
    } catch (error) {
      throw mapModelAdminError(error);
    }
  }

  async function discoverModels(body) {
    if (!models) throw new ApiError(API_ERROR.BUSY, "model administration is not configured");
    if (!isObject(body)) throw invalid("request body must be a JSON object");
    try {
      return await models.discoverModels(body);
    } catch (error) {
      throw mapModelAdminError(error);
    }
  }

  async function deleteModel(modelId) {
    if (!models) throw new ApiError(API_ERROR.BUSY, "model administration is not configured");
    let references = 0;
    if (typeof conversationStore.countConversationsUsingModel === "function") {
      references = await conversationStore.countConversationsUsingModel(modelId);
    }
    if (references > 0) {
      throw conflict(
        `model ${modelId} is used by ${references} existing conversation(s); reassign them before deleting`,
      );
    }
    try {
      return await models.deleteModel(modelId);
    } catch (error) {
      throw mapModelAdminError(error);
    }
  }

  return {
    createConversation,
    listConversations,
    getConversation,
    renameConversation,
    deleteConversation,
    listMessages,
    appendMessage,
    createAttachment,
    getAttachmentContent,
    listMemory,
    deleteMemory,
    listModels,
    listAdminModels,
    createModel,
    updateModel,
    discoverModels,
    deleteModel,
    // Exposed for the reproducible local two-turn + memory script.
    assembleConversationPrompt,
    deriveConversationTitle,
  };
}
