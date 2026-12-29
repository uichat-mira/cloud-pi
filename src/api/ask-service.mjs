/**
 * Ask run orchestration and HTTP-facing validation (AGT-103).
 *
 * The transport layer is deliberately split from persistence:
 *
 * - B2 (`#55`) owns `run.json` / `events.jsonl`, sequence assignment and the
 *   run state machine. This module only calls the injected `store` interface.
 * - B1 (`src/runtime.mjs`) produces `text_delta` observer events; this module
 *   appends them as `delta` events.
 * - Live fan-out for in-process SSE clients is a transient listener set here,
 *   not an event store. Reconnects replay from `store.readEvents`.
 *
 * Because B2 may not be merged yet, a contract-compliant fake store and fake
 * runtime are enough to exercise every acceptance criterion. The production
 * composition root is expected to pass the real B2 store and B1 runtime.
 *
 * Store interface (all methods required unless noted):
 *
 *   createAskRun({ accountId, prompt, maxOutputTokens, clientRequestId, createdAt })
 *   appendEvent(accountId, runId, { type, data }) -> event with `seq`
 *   finalizeAskRun(accountId, runId, patch) -> updated run
 *   readAskRun(accountId, runId) -> run | null   (null for another account)
 *   readEvents(accountId, runId, since) -> events (inclusive or exclusive)
 *   markDetached(accountId, runId, at|null)      (optional observation)
 */

import { createHash } from "node:crypto";
import { ASK_QUOTA_ERROR, AskQuotaError, createAskQuota } from "../ask/quota.mjs";
import { generateAskRunId } from "../ask/store.mjs";
import { TOOL_BUDGET_EXHAUSTED_MESSAGE } from "../errors.mjs";
import { sanitizeToolSummary } from "../tool-observation.mjs";
import { createAskStream, isTerminalAskEvent } from "./ask-stream.mjs";
import { API_ERROR, ApiError } from "./contracts.mjs";

export const ASK_LIMITS = Object.freeze({
  maxPromptChars: 32_768,
  maxPromptBytes: 128 * 1024,
  defaultMaxOutputTokens: 4_096,
  maxOutputTokens: 4_096,
  maxClientRequestIdChars: 128,
  defaultDetachGraceMs: 30_000,
  defaultHeartbeatMs: 15_000,
  defaultIdempotencyWindowMs: 10 * 60_000,
});

/** `^r-YYYYMMDDThhmmss-[a-z0-9]{6}$` from the frozen Ask contract. */
export const ASK_RUN_ID_PATTERN = /^r-\d{8}T\d{6}-[a-z0-9]{6}$/;

const TERMINAL_STATUS = new Set(["done", "error", "cancelled"]);
const STORE_METHODS = ["createAskRun", "appendEvent", "finalizeAskRun", "readAskRun", "readEvents"];

export function isValidAskRunId(runId) {
  return typeof runId === "string" && ASK_RUN_ID_PATTERN.test(runId);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function invalid(message) {
  return new ApiError(API_ERROR.INVALID_REQUEST, message);
}

function notFound() {
  return new ApiError(API_ERROR.NOT_FOUND, "ask run not found");
}

function isToolBudgetExhausted(result) {
  return typeof result?.error?.code === "string" && result.error.code.toLowerCase() === "tool_budget_exhausted";
}

function unavailable(message) {
  return new ApiError(API_ERROR.BUSY, message);
}

function eventUrl(runId) {
  return `/v1/ask/${runId}/events`;
}

function accountIdHash(accountId) {
  return `sha256:${createHash("sha256").update(String(accountId)).digest("hex")}`;
}

function numberOr(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function projectUsage(usage) {
  if (!isObject(usage)) return null;
  const input = typeof usage.inputTokens === "number" ? usage.inputTokens : numberOr(usage.input, 0);
  const output = typeof usage.outputTokens === "number" ? usage.outputTokens : numberOr(usage.output, 0);
  return {
    inputTokens: input,
    outputTokens: output,
    usageSource: usage.usageSource === "estimated" ? "estimated" : "provider",
  };
}

function totalUsageTokens(usage) {
  if (!isObject(usage)) return 0;
  const input = typeof usage.inputTokens === "number" ? usage.inputTokens : numberOr(usage.input, 0);
  const output = typeof usage.outputTokens === "number" ? usage.outputTokens : numberOr(usage.output, 0);
  return Math.max(0, input) + Math.max(0, output);
}

/**
 * Translate a quota refusal into the HTTP contract. Rate and concurrency share
 * `429` because both are "ask again later"; the budget is a distinct `402` and
 * is never silently downgraded to a free call.
 */
function quotaToApiError(error) {
  if (!(error instanceof AskQuotaError)) return error;
  if (error.code === ASK_QUOTA_ERROR.BUDGET_EXCEEDED) {
    return new ApiError(API_ERROR.BUDGET_EXCEEDED, error.message, { cause: error });
  }
  const details = Number.isFinite(error.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {};
  const headers = Number.isFinite(error.retryAfterMs)
    ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1_000)) }
    : {};
  return new ApiError(API_ERROR.RATE_LIMITED, error.message, { cause: error, details, headers });
}

function toAskView(run) {
  if (!isObject(run)) return null;
  return {
    runId: run.runId,
    status: run.status,
    answer: typeof run.answer === "string" ? run.answer : "",
    finishReason: typeof run.finishReason === "string" ? run.finishReason : null,
    usage: projectUsage(run.usage),
    ...(typeof run.model === "string" ? { model: run.model } : {}),
    createdAt: typeof run.createdAt === "string" ? run.createdAt : null,
    startedAt: typeof run.startedAt === "string" ? run.startedAt : null,
    endedAt: typeof run.endedAt === "string" ? run.endedAt : null,
    lastEventSeq: Number.isSafeInteger(run.lastEventSeq) ? run.lastEventSeq : 0,
    ...(typeof run.cancelledBy === "string" ? { cancelledBy: run.cancelledBy } : {}),
  };
}

function validateCreateBody(body, { assembled = false } = {}) {
  if (!isObject(body)) throw invalid("request body must be a JSON object");

  const prompt = body.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw invalid("prompt is required");
  }
  // A conversation turn is assembled on the server from history + memory, so its
  // character count is not a client wire limit. The byte ceiling still applies.
  if (!assembled && prompt.length > ASK_LIMITS.maxPromptChars) {
    throw invalid(`prompt must not exceed ${ASK_LIMITS.maxPromptChars} characters`);
  }
  if (Buffer.byteLength(prompt, "utf8") > ASK_LIMITS.maxPromptBytes) {
    throw invalid(`prompt must not exceed ${ASK_LIMITS.maxPromptBytes} UTF-8 bytes`);
  }

  const maxOutputTokens = body.maxOutputTokens === undefined
    ? ASK_LIMITS.defaultMaxOutputTokens
    : body.maxOutputTokens;
  if (
    !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    maxOutputTokens > ASK_LIMITS.maxOutputTokens
  ) {
    throw invalid(`maxOutputTokens must be an integer between 1 and ${ASK_LIMITS.maxOutputTokens}`);
  }

  let clientRequestId;
  if (body.clientRequestId !== undefined) {
    if (
      typeof body.clientRequestId !== "string" ||
      body.clientRequestId.length === 0 ||
      body.clientRequestId.length > ASK_LIMITS.maxClientRequestIdChars
    ) {
      throw invalid(`clientRequestId must be a non-empty string up to ${ASK_LIMITS.maxClientRequestIdChars} characters`);
    }
    clientRequestId = body.clientRequestId;
  }

  return { prompt, maxOutputTokens, clientRequestId };
}

/**
 * Create the ask service.
 *
 * Every request-scoped method accepts `{ accountId }`. The constructor
 * `accountId` is only the direct in-process default (tests/diagnostics); the
 * HTTP layer always supplies the verified account on each call.
 *
 * @param {object} options
 * @param {object} options.store B2 event log / run state machine
 * @param {object} [options.runtime] B1 runtime (`run(prompt, { signal, onEvent })`)
 * @param {string} [options.accountId] direct-call default account
 * @param {() => Date} [options.now]
 * @param {number} [options.detachGraceMs]
 * @param {number} [options.heartbeatMs]
 * @param {number} [options.idempotencyWindowMs]
 * @param {object|false} [options.quota] admission quota (AGT-105); `false` disables it
 * @param {object} [options.logger]
 */
export function createAskService({
  store,
  runtime = null,
  accountId = "local-owner",
  now = () => new Date(),
  detachGraceMs = ASK_LIMITS.defaultDetachGraceMs,
  heartbeatMs = ASK_LIMITS.defaultHeartbeatMs,
  idempotencyWindowMs = ASK_LIMITS.defaultIdempotencyWindowMs,
  quota = undefined,
  logger = {},
} = {}) {
  for (const method of STORE_METHODS) {
    if (typeof store?.[method] !== "function") {
      throw new TypeError(`createAskService requires store.${method}`);
    }
  }
  if (typeof accountId !== "string" || accountId.trim().length === 0) {
    throw new TypeError("createAskService requires a non-empty accountId");
  }
  if (!Number.isFinite(detachGraceMs) || detachGraceMs < 0) {
    throw new TypeError("detachGraceMs must be a non-negative number");
  }
  if (!Number.isFinite(heartbeatMs) || heartbeatMs < 0) {
    throw new TypeError("heartbeatMs must be a non-negative number");
  }
  if (!Number.isFinite(idempotencyWindowMs) || idempotencyWindowMs < 0) {
    throw new TypeError("idempotencyWindowMs must be a non-negative number");
  }

  const clock = typeof now === "function" ? now : () => new Date(now);
  const defaultAccountId = accountId;
  const accountFor = (requestAccountId) => requestAccountId ?? defaultAccountId;
  const runKey = (ownerAccountId, runId) => `${ownerAccountId}\u0000${runId}`;

  // Ask always has the contract quota. The default instance is in-memory; the
  // composition root injects a durable one (with `stateDir`) so the daily token
  // budget survives a restart. `quota: false` is only for isolated diagnostics.
  const activeQuota =
    quota === false
      ? null
      : quota ??
        createAskQuota({ persist: false, now: clock });

  // The B2 run fields do not include `clientRequestId`, so the bounded retry
  // window lives here: same account + id for 10 minutes returns the same run.
  // Replace this map when AGT-102 grows a durable idempotency key.
  const idempotency = new Map();
  const pendingCreates = new Map();
  const appendChains = new Map();
  const terminalOps = new Map();
  const activeRuns = new Map();
  const listeners = new Map();
  const subscriberCounts = new Map();
  const detachTimers = new Map();
  const quotaGrants = new Map();
  /** Optional observers notified once a run reaches its terminal state. */
  const settleHooks = new Map();
  /**
   * Tool calls that produced a `started` event but not yet a `finished` one,
   * keyed by run. A terminal or cancelled run closes them explicitly so the
   * stream never ends with an open tool step.
   */
  const openTools = new Map();

  function prune(nowMs) {
    for (const [key, entry] of idempotency) {
      if (nowMs - entry.at > idempotencyWindowMs) idempotency.delete(key);
    }
    for (const [key, entry] of terminalOps) {
      if (nowMs - entry.at > idempotencyWindowMs) terminalOps.delete(key);
    }
  }

  function addListener(key, listener) {
    let set = listeners.get(key);
    if (!set) {
      set = new Set();
      listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
    };
  }

  function publish(key, event) {
    const set = listeners.get(key);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        // A broken SSE client must not affect the run or other clients.
      }
    }
  }

  function append(ownerAccountId, runId, input, terminal) {
    const key = runKey(ownerAccountId, runId);
    const previous = appendChains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const stored = await store.appendEvent(ownerAccountId, runId, {
        type: input.type,
        data: { ...(input.data ?? {}) },
      }, terminal);
      const seq = stored?.seq ?? stored;
      if (!Number.isSafeInteger(seq) || seq < 1) {
        throw new Error("ask store appendEvent must return a numeric seq");
      }
      const event = {
        seq,
        type: stored?.type ?? input.type,
        data:
          stored?.data && typeof stored.data === "object"
            ? { ...stored.data }
            : { ...(input.data ?? {}) },
      };
      publish(key, event);
      return event;
    });
    appendChains.set(key, next);
    void next
      .finally(() => {
        if (appendChains.get(key) === next) appendChains.delete(key);
      })
      .catch(() => {});
    return next;
  }

  function clearDetach(key) {
    const pending = detachTimers.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    detachTimers.delete(key);
  }

  function markDetached(ownerAccountId, runId, attached) {
    try {
      const result = store.markDetached?.(ownerAccountId, runId, attached ? null : clock().toISOString());
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // Detach metadata is diagnostic only.
    }
  }

  /**
   * A run's terminal state is the only point where its concurrency slot is
   * released. A detached run is still `running`, so its slot stays held until
   * the detach grace timer terminates it.
   */
  async function settleQuota(ownerAccountId, key, usage) {
    const grant = quotaGrants.get(key);
    if (!grant) return;
    quotaGrants.delete(key);
    const tokens = totalUsageTokens(usage);
    try {
      if (activeQuota && tokens > 0) await activeQuota.recordUsage({ accountId: ownerAccountId, tokens });
    } catch (error) {
      logger.warn?.(`ask: quota usage record failed (${error?.name ?? "Error"})`);
    } finally {
      grant.release();
    }
  }

  /**
   * Record a `started` tool step. Matching by `toolCallId` keeps concurrent or
   * repeated tool names separate; a missing id means the step cannot be paired,
   * so it is not tracked.
   */
  function noteToolStart(key, event) {
    const name = typeof event?.tool === "string" && event.tool.length > 0 ? event.tool : null;
    if (!name) return null;
    const toolCallId =
      typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : null;
    if (toolCallId) {
      let tools = openTools.get(key);
      if (!tools) {
        tools = new Map();
        openTools.set(key, tools);
      }
      tools.set(toolCallId, { name, startedAt: Date.now() });
    }
    return name;
  }

  /** Remove and return the open step a `tool_result` finishes; unknown results are ignored. */
  function takeToolFinish(key, event) {
    const name = typeof event?.tool === "string" && event.tool.length > 0 ? event.tool : null;
    if (!name) return null;
    const tools = openTools.get(key);
    if (!tools) return null;
    const toolCallId =
      typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : null;
    let entry = toolCallId ? tools.get(toolCallId) : null;
    if (!entry) {
      for (const [id, candidate] of tools) {
        if (candidate.name === name) {
          entry = candidate;
          tools.delete(id);
          break;
        }
      }
    } else {
      tools.delete(toolCallId);
    }
    if (!entry) return null;
    if (tools.size === 0) openTools.delete(key);
    return entry;
  }

  /**
   * Emit a `finished` event for every tool step still open when a run ends.
   * Cancellation is explicit (`cancelled: true`, summary `已取消`) so a client
   * can converge the step instead of leaving it spinning.
   */
  async function closeOpenToolEvents(ownerAccountId, runId, { cancelled }) {
    const key = runKey(ownerAccountId, runId);
    const tools = openTools.get(key);
    if (!tools || tools.size === 0) {
      openTools.delete(key);
      return;
    }
    const pending = [...tools.values()];
    openTools.delete(key);
    for (const entry of pending) {
      await append(ownerAccountId, runId, {
        type: "tool",
        data: {
          phase: "finished",
          name: entry.name,
          ok: false,
          durationMs: Math.max(0, Date.now() - entry.startedAt),
          summary: cancelled ? "已取消" : "未完成",
          ...(cancelled ? { cancelled: true } : {}),
        },
      }).catch(() => {});
    }
  }

  function terminate(ownerAccountId, runId, { event, status, finishReason, answer, usage, cancelledBy }) {
    const key = runKey(ownerAccountId, runId);
    const existing = terminalOps.get(key);
    if (existing) return existing.promise;

    const entry = { at: clock().getTime(), promise: null };
    entry.promise = (async () => {
      clearDetach(key);
      // Close any in-flight tool steps before the terminal frame so the client
      // sees every `started` paired with a `finished` (cancelled on abort).
      await closeOpenToolEvents(ownerAccountId, runId, { cancelled: status === "cancelled" });
      const patch = {
        status,
        finishReason: finishReason ?? (status === "done" ? "stop" : status),
        endedAt: clock().toISOString(),
        ...(answer !== undefined ? { answer } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(cancelledBy ? { cancelledBy } : {}),
      };
      if (event) await append(ownerAccountId, runId, event, patch);
      await store.finalizeAskRun(ownerAccountId, runId, patch);
      await settleQuota(ownerAccountId, key, patch.usage);
      const final = await store.readAskRun(ownerAccountId, runId);
      const hook = settleHooks.get(key);
      settleHooks.delete(key);
      if (hook) {
        try {
          await hook(toAskView(final));
        } catch (error) {
          logger.warn?.(`ask: settle observer failed (${error?.name ?? "Error"})`);
        }
      }
      return final;
    })();
    entry.promise.catch(() => {
      if (terminalOps.get(key) === entry) terminalOps.delete(key);
    });
    terminalOps.set(key, entry);
    return entry.promise;
  }

  function scheduleDetach(ownerAccountId, key, runId) {
    if (detachTimers.has(key) || terminalOps.has(key)) return;
    markDetached(ownerAccountId, runId, false);
    const timer = setTimeout(() => {
      detachTimers.delete(key);
      if ((subscriberCounts.get(key) ?? 0) > 0 || terminalOps.has(key)) return;
      const controller = activeRuns.get(key);
      void terminate(ownerAccountId, runId, {
        status: "cancelled",
        finishReason: "cancelled",
        cancelledBy: "disconnect",
        event: {
          type: "error",
          data: { code: "CANCELLED", message: "client disconnected beyond grace", retryable: false },
        },
      })
        .then(() => {
          controller?.abort();
        })
        .catch((error) => {
          logger.warn?.(`ask: detach cancellation failed (${error?.name ?? "Error"})`);
        });
    }, detachGraceMs);
    timer.unref?.();
    detachTimers.set(key, { timer, runId });
  }

  function addSubscriber(ownerAccountId, key, runId) {
    clearDetach(key);
    subscriberCounts.set(key, (subscriberCounts.get(key) ?? 0) + 1);
    markDetached(ownerAccountId, runId, true);
  }

  function releaseSubscriber(ownerAccountId, key, runId, { terminal }) {
    const count = (subscriberCounts.get(key) ?? 1) - 1;
    if (count > 0) {
      subscriberCounts.set(key, count);
      return;
    }
    subscriberCounts.delete(key);
    if (!terminal && !terminalOps.has(key)) scheduleDetach(ownerAccountId, key, runId);
  }

  async function readRun(ownerAccountId, runId) {
    try {
      return await store.readAskRun(ownerAccountId, runId);
    } catch (error) {
      // The production store signals a missing/foreign run by throwing; the
      // HTTP contract is a plain 404, not a 500.
      if (error?.code === "not_found") return null;
      throw error;
    }
  }

  async function createNew(ownerAccountId, input, nowDate, nowMs, idempotencyKey, extras = {}) {
    if (!runtime || typeof runtime.run !== "function") {
      throw unavailable("ask runtime is not configured");
    }

    // Admission happens before the run exists: reserve the concurrency slot,
    // then the rate window, then the daily budget. A refusal here creates no
    // run and holds no slot.
    let grant = null;
    if (activeQuota) {
      try {
        grant = await activeQuota.acquire({ accountId: ownerAccountId });
      } catch (error) {
        throw quotaToApiError(error);
      }
    }

    let run;
    try {
      run = await store.createAskRun({
        accountId: ownerAccountId,
        runId: extras.runId ?? generateAskRunId({ now: nowDate }),
        prompt: input.prompt,
        maxOutputTokens: input.maxOutputTokens,
        clientRequestId: input.clientRequestId,
        createdAt: nowDate.toISOString(),
        ...(extras.model?.id ? { model: extras.model.id } : {}),
      });
      if (!isValidAskRunId(run?.runId)) {
        throw new Error("ask store returned an invalid runId");
      }
      if (idempotencyKey) idempotency.set(idempotencyKey, { runId: run.runId, at: nowMs });
      const key = runKey(ownerAccountId, run.runId);
      if (typeof extras.onTerminal === "function") {
        settleHooks.set(key, extras.onTerminal);
      }

      const startedAt = clock().toISOString();
      await append(ownerAccountId, run.runId, {
        type: "meta",
        data: {
          ...(isObject(extras.meta) ? extras.meta : {}),
          v: 2,
          runId: run.runId,
          accountIdHash: accountIdHash(ownerAccountId),
          model: extras.model?.id ?? runtime.model?.modelId ?? null,
          maxOutputTokens: input.maxOutputTokens,
          startedAt,
        },
      });
    } catch (error) {
      grant?.release();
      if (run?.runId) settleHooks.delete(runKey(ownerAccountId, run.runId));
      throw error;
    }
    if (grant) quotaGrants.set(runKey(ownerAccountId, run.runId), grant);

    startExecution(ownerAccountId, run.runId, input.prompt, extras.customTools, extras.model, extras.images);
    const current = (await readRun(ownerAccountId, run.runId)) ?? run;
    return { ...toAskView(current), eventsUrl: eventUrl(run.runId), reused: false };
  }

  async function create(body, { accountId: requestAccountId, meta, customTools, onTerminal, model, images, assembled = false, runId } = {}) {
    const ownerAccountId = accountFor(requestAccountId);
    const input = validateCreateBody(body, { assembled });
    if (runId !== undefined && !isValidAskRunId(runId)) throw invalid("runId is invalid");
    const nowDate = clock();
    const nowMs = nowDate.getTime();
    const extras = { meta, customTools, onTerminal, model, images, runId };
    prune(nowMs);

    if (input.clientRequestId) {
      const key = JSON.stringify([ownerAccountId, meta?.conversationId ?? null, input.clientRequestId]);
      const cached = idempotency.get(key);
      if (cached && nowMs - cached.at <= idempotencyWindowMs) {
        const run = await readRun(ownerAccountId, cached.runId);
        if (run) return { ...toAskView(run), eventsUrl: eventUrl(run.runId), reused: true };
        idempotency.delete(key);
      }
      const pending = pendingCreates.get(key);
      if (pending) return { ...(await pending), reused: true };
      const promise = createNew(ownerAccountId, input, nowDate, nowMs, key, extras);
      pendingCreates.set(key, promise);
      try {
        return await promise;
      } finally {
        pendingCreates.delete(key);
      }
    }

    return await createNew(ownerAccountId, input, nowDate, nowMs, null, extras);
  }

  function startExecution(ownerAccountId, runId, prompt, customTools, model, images) {
    const key = runKey(ownerAccountId, runId);
    const controller = new AbortController();
    activeRuns.set(key, controller);
    setImmediate(() => {
      if (terminalOps.has(key)) {
        activeRuns.delete(key);
        return;
      }
      void execute(ownerAccountId, runId, prompt, controller, customTools, model, images).catch((error) => {
        logger.warn?.(`ask: execution failed (${error?.name ?? "Error"})`);
      });
    });
  }

  async function execute(ownerAccountId, runId, prompt, controller, customTools, model, images) {
    const key = runKey(ownerAccountId, runId);
    if (terminalOps.has(key)) {
      activeRuns.delete(key);
      return;
    }
    let record;
    try {
      record = await runtime.run(prompt, {
        signal: controller.signal,
        customTools,
        ...(model ? { model } : {}),
        ...(Array.isArray(images) && images.length > 0 ? { images } : {}),
        onEvent: (event) => {
          if (terminalOps.has(key)) return;
          if (event?.type === "text_delta") {
            if (typeof event.delta !== "string" || event.delta.length === 0) return;
            void append(ownerAccountId, runId, { type: "delta", data: { text: event.delta } }).catch(() => {});
            return;
          }
          if (event?.type === "tool_call") {
            const name = noteToolStart(key, event);
            if (!name) return;
            const summary = sanitizeToolSummary(event.summary);
            void append(ownerAccountId, runId, {
              type: "tool",
              data: { phase: "started", name, ...(summary ? { summary } : {}) },
            }).catch(() => {});
            return;
          }
          if (event?.type === "tool_result") {
            const finished = takeToolFinish(key, event);
            if (!finished) return;
            const summary = sanitizeToolSummary(event.summary);
            const durationMs =
              Number.isFinite(event.durationMs) && event.durationMs >= 0 ? Math.round(event.durationMs) : undefined;
            void append(ownerAccountId, runId, {
              type: "tool",
              data: {
                phase: "finished",
                name: finished.name,
                ok: event.status === "ok",
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(summary ? { summary } : {}),
              },
            }).catch(() => {});
          }
        },
      });
    } catch {
      if (!terminalOps.has(key)) {
        await terminate(ownerAccountId, runId, {
          status: "error",
          finishReason: "error",
          answer: "",
          event: { type: "error", data: { code: "UPSTREAM_FAILED", message: "ask run failed", retryable: true } },
        });
      }
      activeRuns.delete(key);
      return;
    }

    activeRuns.delete(key);
    if (terminalOps.has(key)) return;
    const result = isObject(record) ? record : { status: "failed" };

    const usage = projectUsage(result.usage);
    if (controller.signal.aborted || result.status === "cancelled") {
      await terminate(ownerAccountId, runId, {
        status: "cancelled",
        finishReason: "cancelled",
        answer: typeof result.text === "string" ? result.text : "",
        ...(usage ? { usage } : {}),
        cancelledBy: "client",
        event: { type: "error", data: { code: "CANCELLED", message: "run was cancelled", retryable: false } },
      });
      return;
    }

    if (result.status === "succeeded" && !isToolBudgetExhausted(result)) {
      const finalUsage = usage ?? { inputTokens: 0, outputTokens: 0, usageSource: "estimated" };
      const finishReason = result.stopReason === "length" ? "length" : "stop";
      await terminate(ownerAccountId, runId, {
        status: "done",
        finishReason,
        answer: typeof result.text === "string" ? result.text : "",
        usage: finalUsage,
        event: {
          type: "done",
          data: {
            finishReason,
            usage: finalUsage,
            ...(Number.isFinite(result.durationMs) ? { durationMs: result.durationMs } : {}),
          },
        },
      });
      return;
    }

    if (isToolBudgetExhausted(result)) {
      await terminate(ownerAccountId, runId, {
        status: "error",
        finishReason: "error",
        ...(usage ? { usage } : {}),
        answer: typeof result.text === "string" ? result.text : "",
        event: {
          type: "error",
          data: {
            code: "TOOL_BUDGET_EXHAUSTED",
            message:
              typeof result.error?.message === "string" && result.error.message.length > 0
                ? result.error.message
                : TOOL_BUDGET_EXHAUSTED_MESSAGE,
            retryable: false,
          },
        },
      });
      return;
    }

    const timedOut = result.status === "timeout";
    await terminate(ownerAccountId, runId, {
      status: "error",
      finishReason: "error",
      ...(usage ? { usage } : {}),
      answer: typeof result.text === "string" ? result.text : "",
      event: {
        type: "error",
        data: {
          code: timedOut ? "TIMEOUT" : "UPSTREAM_FAILED",
          message: timedOut ? "ask run timed out" : "ask run failed",
          retryable: true,
        },
      },
    });
  }

  async function get(runId, { accountId: requestAccountId } = {}) {
    const ownerAccountId = accountFor(requestAccountId);
    if (!isValidAskRunId(runId)) throw invalid("invalid ask run id");
    const run = await readRun(ownerAccountId, runId);
    if (!run) throw notFound();
    return toAskView(run);
  }

  async function openEvents(runId, { since = 0, accountId: requestAccountId } = {}) {
    const ownerAccountId = accountFor(requestAccountId);
    if (!isValidAskRunId(runId)) throw invalid("invalid ask run id");
    const run = await readRun(ownerAccountId, runId);
    if (!run) throw notFound();
    if (!Number.isSafeInteger(since) || since < 0) throw invalid("since must be a non-negative integer");

    const lastSeq = Number.isSafeInteger(run.lastEventSeq) ? run.lastEventSeq : 0;
    const startSince = Math.min(since, lastSeq);
    const key = runKey(ownerAccountId, runId);
    const initiallyTerminal = TERMINAL_STATUS.has(run.status);

    addSubscriber(ownerAccountId, key, runId);
    let stream;
    try {
      stream = await createAskStream({
        readEvents: async (from) => {
          const events = await store.readEvents(ownerAccountId, runId, from);
          return Array.isArray(events) ? events : [];
        },
        subscribe: (listener) => addListener(key, listener),
        since: startSince,
        heartbeatMs,
        endAfterReplay: initiallyTerminal,
        onTerminal: () => clearDetach(key),
        onClose: ({ terminal }) =>
          releaseSubscriber(ownerAccountId, key, runId, { terminal: terminal || initiallyTerminal }),
        logger,
      });
    } catch (error) {
      releaseSubscriber(ownerAccountId, key, runId, { terminal: true });
      throw error;
    }
    return stream;
  }

  async function cancel(runId, { accountId: requestAccountId } = {}) {
    const ownerAccountId = accountFor(requestAccountId);
    if (!isValidAskRunId(runId)) throw invalid("invalid ask run id");
    const key = runKey(ownerAccountId, runId);
    const run = await readRun(ownerAccountId, runId);
    if (!run) throw notFound();
    clearDetach(key);

    if (TERMINAL_STATUS.has(run.status)) return toAskView(run);

    const final = await terminate(ownerAccountId, runId, {
      status: "cancelled",
      finishReason: "cancelled",
      answer: typeof run.answer === "string" ? run.answer : "",
      cancelledBy: "client",
      event: { type: "error", data: { code: "CANCELLED", message: "run was cancelled", retryable: false } },
    });
    activeRuns.get(key)?.abort();
    return final ? toAskView(final) : { runId, status: "cancelled" };
  }

  /**
   * Permanently delete a run when the owning conversation is deleted. This
   * intentionally bypasses the terminal-state guard because the data must no
   * longer be readable, but an in-flight run is cancelled first so the runtime
   * cannot keep writing into the removed directory.
   */
  async function deleteRun(runId, { accountId: requestAccountId } = {}) {
    const ownerAccountId = accountFor(requestAccountId);
    if (!isValidAskRunId(runId)) throw invalid("invalid ask run id");
    const key = runKey(ownerAccountId, runId);
    const run = await readRun(ownerAccountId, runId);
    if (!run) return { runId, deleted: false };
    if (!TERMINAL_STATUS.has(run.status)) {
      try {
        await cancel(runId, { accountId: ownerAccountId });
      } catch {
        // Cancellation is best effort; the directory is removed either way.
      }
    }
    clearDetach(key);
    activeRuns.get(key)?.abort();
    activeRuns.delete(key);
    terminalOps.delete(key);
    settleHooks.delete(key);
    quotaGrants.delete(key);
    openTools.delete(key);
    listeners.delete(key);
    subscriberCounts.delete(key);
    if (typeof store.deleteAskRun === "function") {
      const result = await store.deleteAskRun(ownerAccountId, runId);
      return { runId, deleted: result?.deleted === true };
    }
    return { runId, deleted: false };
  }

  return {
    async create(body, options) {
      return await create(body, options);
    },
    get,
    openEvents,
    cancel,
    deleteRun,
    /** Exposed for tests/diagnostics; never used by the HTTP layer directly. */
    get accountId() {
      return accountId;
    },
    isTerminalEvent: isTerminalAskEvent,
  };
}
