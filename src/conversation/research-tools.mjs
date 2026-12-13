/**
 * Governed research tools for conversation runs (AGT-123).
 *
 * `research_web_search` / `research_read_page` already exist for the research
 * executor. A conversation turn must not hand the model the raw tools for an
 * unbounded run, so this module wraps them with the conversation budget:
 *
 *   - at most `maxSearches` searches and `maxPages` page reads per run;
 *   - at most `maxToolCalls` research calls in total;
 *   - one wall-clock timeout per tool call (the read/search HTTP client also has
 *     its own per-attempt timeout and byte cap);
 *   - at most `maxSearchResults` results per search;
 *   - at most `maxResultChars` model-facing characters per tool result.
 *
 * Exceeding a budget or a timeout returns a structured error instead of throwing:
 * the model then has to answer from the evidence it already has and say that the
 * evidence is insufficient. A caller abort still throws, so cancellation keeps
 * its normal runtime semantics.
 *
 * Everything returned by the wrapped tools is untrusted web content; the base
 * implementations already fence it. Truncation keeps that fence closed.
 */
import { ERROR_CODE, TOOL } from "../research/contracts.mjs";
import { abortError, isAbortError } from "../research/net/http.mjs";

export const CONVERSATION_RESEARCH_LIMITS = Object.freeze({
  maxSearches: 4,
  maxPages: 4,
  // One below the Ask runtime tool-call cap, so the model receives a
  // model-visible budget refusal and can still answer instead of the runtime
  // terminating the run on the next call.
  maxToolCalls: 6,
  perToolTimeoutMs: 20_000,
  maxSearchResults: 6,
  maxResultChars: 12_000,
});

export const RESEARCH_TOOL_NAMES = Object.freeze([TOOL.SEARCH, TOOL.READ_PAGE]);

const TRUNCATION_MARKER = "\n…[tool result truncated by the conversation budget]";
const FENCE_CLOSE = "\n</untrusted_web_content>";
const INSUFFICIENT_EVIDENCE_NOTE =
  "Do not retry this call. Answer using only the evidence already gathered and explicitly state that the evidence is insufficient.";

function toolKind(name) {
  if (name === TOOL.SEARCH) return "search";
  if (name === TOOL.READ_PAGE) return "page";
  return "other";
}

function budgetRefusal(kind, limits, counters) {
  if (counters.calls >= limits.maxToolCalls) {
    return `maxToolCalls (${limits.maxToolCalls}) exhausted`;
  }
  if (kind === "search" && counters.searches >= limits.maxSearches) {
    return `maxSearches (${limits.maxSearches}) exhausted`;
  }
  if (kind === "page" && counters.pages >= limits.maxPages) {
    return `maxPages (${limits.maxPages}) exhausted`;
  }
  return null;
}

function errorResult(name, code, message, extra = {}) {
  const safeCode = Object.values(ERROR_CODE).includes(code) ? code : ERROR_CODE.INTERNAL_ERROR;
  return {
    content: [
      {
        type: "text",
        text: `${name} failed [${safeCode}]: ${message}\n${INSUFFICIENT_EVIDENCE_NOTE}`,
      },
    ],
    details: {
      status: "error",
      tool: name,
      ...extra,
      error: { code: safeCode, message: String(message).slice(0, 500), retryable: false },
    },
    isError: true,
  };
}

function budgetResult(name, reason) {
  return errorResult(name, ERROR_CODE.BUDGET_EXCEEDED, reason, {
    ...(reason ? { budget: reason } : {}),
  });
}

function timeoutResult(name, timeoutMs) {
  return errorResult(name, ERROR_CODE.TIMEOUT, `tool call exceeded ${timeoutMs}ms`, { timeoutMs });
}

function truncateText(text, maxChars) {
  if (typeof text !== "string" || text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  // Reserve room for the truncation marker and, when needed, the closing fence,
  // so the final model-facing text never exceeds the configured cap.
  const marker = maxChars >= TRUNCATION_MARKER.length + FENCE_CLOSE.length ? TRUNCATION_MARKER : "…";
  const budget = Math.max(0, maxChars - marker.length - FENCE_CLOSE.length);
  const out = text.slice(0, budget);
  const open = out.indexOf("<untrusted_web_content");
  const closed = out.lastIndexOf("</untrusted_web_content>");
  const needsClose = open !== -1 && closed < open;
  return `${out}${needsClose ? FENCE_CLOSE : ""}${marker}`.slice(0, maxChars);
}

function truncateResult(result, maxChars) {
  if (!result || !Array.isArray(result.content)) return result;
  let remaining = maxChars;
  const content = result.content.map((part) => {
    if (part?.type !== "text" || typeof part.text !== "string") return part;
    const text = truncateText(part.text, remaining);
    remaining = Math.max(0, remaining - Math.min(part.text.length, remaining));
    return { ...part, text };
  });
  return { ...result, content };
}

function withFailureNote(result) {
  if (!result || result.isError !== true) return result;
  const base = Array.isArray(result.content) ? [...result.content] : [];
  base.push({ type: "text", text: INSUFFICIENT_EVIDENCE_NOTE });
  return { ...result, content: base };
}

function clampSearchParams(name, params, limits) {
  if (name !== TOOL.SEARCH || !params || typeof params !== "object") return params;
  const requested = Number(params.maxResults);
  const maxResults =
    Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), limits.maxSearchResults)
      : limits.maxSearchResults;
  return { ...params, maxResults };
}

function resolveLimits(overrides = {}) {
  const resolved = {};
  for (const [key, fallback] of Object.entries(CONVERSATION_RESEARCH_LIMITS)) {
    const value = overrides?.[key];
    resolved[key] =
      Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  }
  return resolved;
}

async function executeBounded(definition, args, callerSignal, timeoutMs) {
  const [toolCallId, params, , onUpdate, context] = args;

  // A ref'd `setTimeout` (unlike `AbortSignal.timeout`, whose timer is unref'd)
  // keeps the event loop alive until the timeout is able to settle the race.
  // Otherwise an awaited call can be left pending forever whenever nothing else
  // is scheduled, which is exactly the "promise still pending" failure mode.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const combinedSignal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;

  const execution = Promise.resolve().then(() =>
    definition.execute(toolCallId, params, combinedSignal, onUpdate, context),
  );
  // If the timeout or a caller abort wins the race, a later rejection from the
  // abandoned tool invocation must not surface as an unhandled rejection.
  execution.catch(() => {});

  let interrupted = false;
  let onAbort;
  const interruption = new Promise((resolve) => {
    if (combinedSignal.aborted) {
      interrupted = true;
      resolve();
      return;
    }
    onAbort = () => {
      interrupted = true;
      resolve();
    };
    combinedSignal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    const outcome = await Promise.race([execution, interruption]);
    if (interrupted || controller.signal.aborted) {
      if (callerSignal?.aborted) throw abortError();
      if (controller.signal.aborted) return { timedOut: true };
    }
    return { result: outcome };
  } catch (error) {
    if (callerSignal?.aborted) {
      throw isAbortError(error) ? error : abortError();
    }
    if (controller.signal.aborted) return { timedOut: true };
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort) combinedSignal.removeEventListener("abort", onAbort);
  }
}

/**
 * Wrap the research tool definitions for one conversation run.
 *
 * Tools are selected by their stable contracts names, so the caller can pass the
 * whole composition-root tool layer. Unknown tools are ignored; the client can
 * never choose the set.
 *
 * @param {{ tools?: object[], limits?: object }} [options]
 * @returns {object[]} wrapped Pi ToolDefinitions (fresh counters per run)
 */
export function createConversationResearchTools({ tools = [], limits: limitOverrides = {} } = {}) {
  const limits = resolveLimits(limitOverrides);
  const byName = new Map();
  for (const definition of Array.isArray(tools) ? tools : []) {
    if (definition && RESEARCH_TOOL_NAMES.includes(definition.name) && !byName.has(definition.name)) {
      byName.set(definition.name, definition);
    }
  }
  if (byName.size === 0) return [];

  const counters = { calls: 0, searches: 0, pages: 0 };
  return RESEARCH_TOOL_NAMES.filter((name) => byName.has(name)).map((name) => {
    const definition = byName.get(name);
    const kind = toolKind(name);
    return {
      ...definition,
      async execute(...args) {
        const [toolCallId, rawParams, callerSignal, onUpdate, context] = args;
        if (callerSignal?.aborted) throw abortError();

        const refusal = budgetRefusal(kind, limits, counters);
        if (refusal) {
          return budgetResult(name, refusal);
        }

        counters.calls += 1;
        if (kind === "search") counters.searches += 1;
        if (kind === "page") counters.pages += 1;

        const params = clampSearchParams(name, rawParams, limits);
        const outcome = await executeBounded(
          definition,
          [toolCallId, params, callerSignal, onUpdate, context],
          callerSignal,
          limits.perToolTimeoutMs,
        );
        if (outcome.timedOut) return timeoutResult(name, limits.perToolTimeoutMs);
        return truncateResult(withFailureNote(outcome.result), limits.maxResultChars);
      },
    };
  });
}

export { INSUFFICIENT_EVIDENCE_NOTE, TRUNCATION_MARKER };
