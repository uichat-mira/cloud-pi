/**
 * Account-isolated persistence for Ask runs (AGT-102).
 *
 * Layout (see docs/architecture/ask-sse-v1.md):
 *
 *   <STATE_DIR>/ask/<accountId>/<runId>/run.json
 *   <STATE_DIR>/ask/<accountId>/<runId>/events.jsonl
 *
 * `run.json` is an atomically replaced snapshot of the run lifecycle. The
 * event log is append-only and each line is one JSON event:
 *
 *   {"seq":1,"type":"meta","at":"…","data":{"seq":1,…}}
 *
 * `seq` starts at 1 and is strictly increasing, so a client can resume from a
 * known cursor (`since`) after a disconnect. Events are written immediately on
 * append: the acceptance contract requires every accepted event to be visible
 * in `events.jsonl` right after `appendEvent` resolves. The heavier derived
 * `run.json` snapshot (`lastEventSeq`) and retention scans are throttled to at
 * most once per 250ms or 64 events, and every terminal/read/recovery path
 * force-flushes the snapshot.
 *
 * Isolation is structural: a run is addressed by both `accountId` and `runId`,
 * and both are validated as single safe path segments. A caller that asks for
 * another account's run therefore resolves to a different path, which is a
 * plain `not_found` (the HTTP layer maps that to 404, never 403).
 */
import { createKeyedQueue } from "../keyed-queue.mjs";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { atomicWriteFile } from "../fs/atomic.mjs";

/** `r-<UTC yyyymmddThhmmss>-<6 lowercase alphanumeric>` (frozen Ask contract). */
export const ASK_RUN_ID_PATTERN = /^r-\d{8}T\d{6}-[a-z0-9]{6}$/;

/** Ask run lifecycle. */
export const ASK_STATUS = Object.freeze({
  QUEUED: "queued",
  RUNNING: "running",
  DONE: "done",
  ERROR: "error",
  CANCELLED: "cancelled",
});

/** Event types from the `cloud.pi.ask.v2` protocol (v1 plus `tool`). */
export const ASK_EVENT = Object.freeze({
  META: "meta",
  DELTA: "delta",
  TOOL: "tool",
  DONE: "done",
  ERROR: "error",
});

export const ASK_FINISH_REASON = Object.freeze({
  STOP: "stop",
  LENGTH: "length",
  ERROR: "error",
  CANCELLED: "cancelled",
});

/** Who ended a cancelled run; `disconnect` is the 30s detach grace expiry. */
export const ASK_CANCELLED_BY = Object.freeze({
  CLIENT: "client",
  DISCONNECT: "disconnect",
});

/** Machine-readable store failures. */
export const ASK_ERROR = Object.freeze({
  INVALID_REQUEST: "invalid_request",
  INVALID_ACCOUNT_ID: "invalid_account_id",
  INVALID_RUN_ID: "invalid_run_id",
  INVALID_TRANSITION: "invalid_transition",
  NOT_FOUND: "not_found",
  PARSE_ERROR: "parse_error",
  CONFLICT: "conflict",
  /** `since` points at events that retention already removed. */
  EVENTS_EXPIRED: "events_expired",
});

export const ASK_ARTIFACT = Object.freeze({
  RUN: "run.json",
  EVENTS: "events.jsonl",
});

export const ASK_DEFAULTS = Object.freeze({
  stateDir: ".work/cloud-agent",
  /** Keep the last 24h of events per run. */
  eventRetentionMs: 24 * 60 * 60 * 1000,
  /** Keep at most 2MB of events per run. */
  maxEventBytes: 2 * 1024 * 1024,
  /** Snapshot/prune throttle: at most one derived write per interval … */
  eventFlushIntervalMs: 250,
  /** … or per this many events, whichever comes first. */
  eventFlushThreshold: 64,
});

/** Shared state root env var, matching the unified runtime entry point. */
export const ASK_STATE_ENV = "CLOUD_AGENT_STATE_DIR";

const TERMINAL_STATUSES = new Set([
  ASK_STATUS.DONE,
  ASK_STATUS.ERROR,
  ASK_STATUS.CANCELLED,
]);
const ALL_STATUSES = new Set(Object.values(ASK_STATUS));
const FINISH_REASONS = new Set(Object.values(ASK_FINISH_REASON));

export class AskStoreError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "AskStoreError";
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

function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(status);
}

/** @param {unknown} runId */
export function isValidAskRunId(runId) {
  return typeof runId === "string" && ASK_RUN_ID_PATTERN.test(runId);
}

/**
 * An account id becomes one directory segment. It may be opaque, but it may
 * never contain a separator, control character or `..` traversal.
 *
 * @param {unknown} accountId
 */
export function isValidAccountId(accountId) {
  if (typeof accountId !== "string") return false;
  if (accountId.length === 0 || accountId.length > 200) return false;
  if (accountId.trim() !== accountId) return false;
  if (accountId === "." || accountId === "..") return false;
  if (accountId.includes("..")) return false;
  if (accountId.includes("/") || accountId.includes("\\") || accountId.includes("\0")) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(accountId)) return false;
  return true;
}

/** Resolve `<stateDir>/ask`: explicit argument > env > default. Absolute. */
export function resolveAskRoot({ stateDir, env = process.env } = {}) {
  if (typeof stateDir === "string" && stateDir.trim()) {
    return resolve(stateDir.trim(), "ask");
  }
  const fromEnv = env?.[ASK_STATE_ENV];
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return resolve(fromEnv.trim(), "ask");
  }
  return resolve(ASK_DEFAULTS.stateDir, "ask");
}

/** Generate a contract-compatible run id, e.g. `r-20261210T124501-a1b2c3`. */
export function generateAskRunId({ now = new Date(), random = randomBytes } = {}) {
  const date = now instanceof Date ? now : new Date(now);
  const compact = date.toISOString().replace(/[-:]/g, "").slice(0, 15);
  const suffix = Buffer.from(random(3)).toString("hex").slice(0, 6);
  return `r-${compact}-${suffix}`;
}

function assertAccountId(accountId) {
  if (!isValidAccountId(accountId)) {
    throw new AskStoreError(
      ASK_ERROR.INVALID_ACCOUNT_ID,
      `accountId must be one safe path segment, got ${JSON.stringify(accountId)}`,
    );
  }
  return accountId;
}

function assertRunId(runId) {
  if (!isValidAskRunId(runId) || runId.includes("..")) {
    throw new AskStoreError(
      ASK_ERROR.INVALID_RUN_ID,
      `runId must match ${ASK_RUN_ID_PATTERN}, got ${JSON.stringify(runId)}`,
    );
  }
  return runId;
}

/**
 * Join path segments beneath `root` and refuse any result that escapes it.
 *
 * `assertAccountId` / `assertRunId` already reject separators and `..`, so this
 * is a second, structural barrier: even if a future caller forgets to validate,
 * a resolved path outside the ask root throws instead of reading or writing
 * another account's files (or the host filesystem).
 */
function safeJoin(root, ...segments) {
  const base = resolve(root);
  const target = resolve(base, ...segments);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (target !== base && !target.startsWith(prefix)) {
    throw new AskStoreError(
      ASK_ERROR.INVALID_RUN_ID,
      `resolved ask path escapes the ask root: ${JSON.stringify(segments)}`,
    );
  }
  return target;
}

/**
 * Validate a persisted `run.json`. Corrupt/forged records are refused instead
 * of being served to a caller.
 *
 * @param {unknown} run
 * @param {{ expectAccountId?: string, expectRunId?: string }} [options]
 */
export function assertAskRunShape(run, { expectAccountId, expectRunId } = {}) {
  const fail = (reason) => {
    throw new AskStoreError(ASK_ERROR.PARSE_ERROR, `invalid ask run record: ${reason}`);
  };
  if (!isPlainObject(run)) fail("not a JSON object");
  if (!isValidAskRunId(run.runId)) fail("missing or malformed runId");
  if (!isValidAccountId(run.accountId)) fail("missing or malformed accountId");
  if (expectRunId && run.runId !== expectRunId) {
    fail(`runId ${run.runId} does not match directory ${expectRunId}`);
  }
  if (expectAccountId && run.accountId !== expectAccountId) {
    fail(`accountId ${run.accountId} does not match directory ${expectAccountId}`);
  }
  if (!ALL_STATUSES.has(run.status)) fail(`unknown status ${JSON.stringify(run.status)}`);
  if (run.answer !== null && typeof run.answer !== "string") fail("answer must be a string or null");
  if (run.finishReason !== null && !FINISH_REASONS.has(run.finishReason)) {
    fail(`unknown finishReason ${JSON.stringify(run.finishReason)}`);
  }
  if (run.usage !== null && !isPlainObject(run.usage)) fail("usage must be an object or null");
  if (!Number.isInteger(run.lastEventSeq) || run.lastEventSeq < 0) {
    fail("lastEventSeq must be a non-negative integer");
  }
  if (run.detachedAt !== null && !isIsoTimestamp(run.detachedAt)) {
    fail("detachedAt must be an ISO timestamp or null");
  }
  if (run.cancelledBy !== null && (typeof run.cancelledBy !== "string" || !run.cancelledBy)) {
    fail("cancelledBy must be a non-empty string or null");
  }
  if (run.model !== undefined && run.model !== null && (typeof run.model !== "string" || !run.model)) {
    fail("model must be a non-empty string or null");
  }
  if (!isIsoTimestamp(run.createdAt)) fail("createdAt must be an ISO timestamp");
  if (run.startedAt !== null && !isIsoTimestamp(run.startedAt)) {
    fail("startedAt must be an ISO timestamp or null");
  }
  if (run.endedAt !== null && !isIsoTimestamp(run.endedAt)) {
    fail("endedAt must be an ISO timestamp or null");
  }
  return run;
}

function assertEventShape(event) {
  const fail = (reason) => {
    throw new AskStoreError(ASK_ERROR.PARSE_ERROR, `invalid ask event: ${reason}`);
  };
  if (!isPlainObject(event)) fail("not a JSON object");
  if (!Number.isInteger(event.seq) || event.seq < 1) fail("seq must be a positive integer");
  if (typeof event.type !== "string" || !event.type) fail("missing event type");
  if (!isIsoTimestamp(event.at)) fail("missing or invalid event timestamp");
  if (!isPlainObject(event.data)) fail("missing event data object");
  return event;
}

function clone(value) {
  return structuredClone(value);
}

function byteLength(text) {
  return Buffer.byteLength(text, "utf8");
}

function buildRunRecord({ accountId, runId, createdAt, model = null }) {
  return {
    runId,
    accountId,
    status: ASK_STATUS.QUEUED,
    answer: null,
    finishReason: null,
    usage: null,
    model: typeof model === "string" && model.length > 0 ? model : null,
    lastEventSeq: 0,
    detachedAt: null,
    cancelledBy: null,
    createdAt,
    startedAt: null,
    endedAt: null,
  };
}

/**
 * Normalize the caller's event envelope into a payload map. Both shapes work:
 *
 *   appendEvent(account, run, { type: "delta", data: { text: "你" } })
 *   appendEvent(account, run, { type: "delta", text: "你" })
 */
function normalizeEventInput(event) {
  if (!isPlainObject(event)) {
    throw new AskStoreError(ASK_ERROR.INVALID_REQUEST, "appendEvent requires an event object");
  }
  const { type, seq: _seq, at: _at, data, ...rest } = event;
  if (typeof type !== "string" || !type) {
    throw new AskStoreError(ASK_ERROR.INVALID_REQUEST, "appendEvent requires a non-empty event type");
  }
  if (data !== undefined && !isPlainObject(data)) {
    throw new AskStoreError(ASK_ERROR.INVALID_REQUEST, "event data must be an object when provided");
  }
  const payload = data === undefined ? { ...rest } : { ...rest, ...data };
  return { type, payload };
}

function serializeEvent(event) {
  return `${JSON.stringify(event)}\n`;
}

function serializeEvents(events) {
  if (events.length === 0) return "";
  return events.map(serializeEvent).join("");
}

/**
 * Read and validate `events.jsonl`. A crash can leave a partial final line
 * (no trailing newline); that line is reported as repairable rather than
 * treated as a corrupt middle-of-file record.
 */
async function readEventsFile(dir) {
  const file = safeJoin(dir, ASK_ARTIFACT.EVENTS);
  let raw;
  try {
    raw = await readFile(file, "utf8"); // NOSONAR path-traversal: accountId/runId are validated single path segments; safeJoin() asserts the ask-root prefix
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return { events: [], size: 0, needsRepair: false, clean: null };
    }
    throw error;
  }
  if (raw.length === 0) {
    return { events: [], size: 0, needsRepair: false, clean: null };
  }

  const endsWithNewline = raw.endsWith("\n");
  const segments = raw.split("\n");
  if (endsWithNewline) segments.pop();

  const events = [];
  let needsRepair = false;
  for (let index = 0; index < segments.length; index += 1) {
    const line = segments[index];
    const isFinalSegment = index === segments.length - 1;
    if (line === "") {
      // Only a trailing empty segment is benign (e.g. a double newline).
      needsRepair = true;
      continue;
    }
    let parsed;
    try {
      parsed = assertEventShape(JSON.parse(line));
    } catch (error) {
      if (isFinalSegment && !endsWithNewline) {
        needsRepair = true;
        continue;
      }
      if (error instanceof AskStoreError) throw error;
      throw new AskStoreError(
        ASK_ERROR.PARSE_ERROR,
        `events.jsonl is not valid JSON at line ${index + 1}`,
      );
    }
    events.push(parsed);
  }

  for (let index = 1; index < events.length; index += 1) {
    if (events[index].seq <= events[index - 1].seq) {
      throw new AskStoreError(
        ASK_ERROR.PARSE_ERROR,
        "events.jsonl seq must be strictly increasing",
      );
    }
  }

  const clean = needsRepair ? serializeEvents(events) : null;
  return { events, size: byteLength(raw), needsRepair, clean };
}

/**
 * Create a store bound to one state root. All methods validate both ids before
 * touching the filesystem.
 *
 * @param {{
 *   stateDir?: string,
 *   env?: Record<string,string>,
 *   now?: () => Date,
 *   eventRetentionMs?: number,
 *   maxEventBytes?: number,
 *   eventFlushIntervalMs?: number,
 *   eventFlushThreshold?: number,
 * }} [options]
 */
export function createAskStore({
  stateDir,
  env = process.env,
  now = () => new Date(),
  eventRetentionMs = ASK_DEFAULTS.eventRetentionMs,
  maxEventBytes = ASK_DEFAULTS.maxEventBytes,
  eventFlushIntervalMs = ASK_DEFAULTS.eventFlushIntervalMs,
  eventFlushThreshold = ASK_DEFAULTS.eventFlushThreshold,
} = {}) {
  const rootDir = resolveAskRoot({ stateDir, env });
  const clock = typeof now === "function" ? now : () => new Date(now);
  const states = new Map();
  const { run: withKey } = createKeyedQueue();

  function nowMs() {
    return clock().getTime();
  }

  function nowIso() {
    return clock().toISOString();
  }

  function runDir(accountId, runId) {
    assertAccountId(accountId);
    assertRunId(runId);
    return safeJoin(rootDir, accountId, runId);
  }

  function runFile(accountId, runId) {
    return safeJoin(runDir(accountId, runId), ASK_ARTIFACT.RUN);
  }

  function eventsFile(accountId, runId) {
    return safeJoin(runDir(accountId, runId), ASK_ARTIFACT.EVENTS);
  }

  function stateKey(accountId, runId) {
    return `${accountId}\u0000${runId}`;
  }

  async function withRunLock(accountId, runId, task) {
    return withKey(stateKey(accountId, runId), task);
  }

  async function writeRunSnapshot(state) {
    assertAskRunShape(state.record, {
      expectAccountId: state.accountId,
      expectRunId: state.runId,
    });
    await atomicWriteFile(
      runFile(state.accountId, state.runId),
      `${JSON.stringify(state.record, null, 2)}\n`,
    );
    state.dirty = false;
    state.lastMetaFlushAt = nowMs();
    state.eventsSinceMetaFlush = 0;
  }

  function clearMetaTimer(state) {
    if (state.metaTimer) {
      clearTimeout(state.metaTimer);
      state.metaTimer = null;
    }
  }

  /**
   * Persist the derived snapshot at most once per throttle window, unless the
   * event threshold is reached. The timer re-acquires the run lock so it can
   * never interleave with an append/finalize snapshot write.
   */
  async function maybePersistSnapshot(state) {
    if (!state.dirty) return;
    const elapsed = nowMs() - state.lastMetaFlushAt;
    const due =
      state.eventsSinceMetaFlush >= eventFlushThreshold ||
      state.lastMetaFlushAt === 0 ||
      elapsed >= eventFlushIntervalMs;
    if (due) {
      clearMetaTimer(state);
      await writeRunSnapshot(state);
      return;
    }
    if (state.metaTimer) return;
    const delay = Math.max(0, eventFlushIntervalMs - elapsed);
    state.metaTimer = setTimeout(() => {
      state.metaTimer = null;
      const { accountId, runId } = state;
      withRunLock(accountId, runId, async () => {
        if (state.dirty) await writeRunSnapshot(state);
      }).catch(() => {
        // The next read/finalize retries; a timer must never throw globally.
      });
    }, delay);
    state.metaTimer.unref?.();
  }

  async function flushSnapshot(state) {
    clearMetaTimer(state);
    if (state.dirty) await writeRunSnapshot(state);
  }

  /**
   * Deterministically converge every cached run: cancel any pending throttle
   * timer and write a still-dirty snapshot. Intended for shutdown and tests, not
   * per-request use, so the snapshot throttle keeps its production benefit.
   * Idempotent when nothing is pending. Waits behind in-flight run work so a
   * timer that already fired cannot race the convergence.
   */
  async function flush() {
    for (const state of [...states.values()]) {
      await withRunLock(state.accountId, state.runId, async () => {
        await flushSnapshot(state);
      });
    }
  }

  async function loadState(accountId, runId) {
    assertAccountId(accountId);
    assertRunId(runId);
    const key = stateKey(accountId, runId);
    const cached = states.get(key);
    if (cached) return cached;

    const dir = runDir(accountId, runId);
    let raw;
    try {
      raw = await readFile(safeJoin(dir, ASK_ARTIFACT.RUN), "utf8"); // NOSONAR path-traversal: accountId/runId are validated single path segments; safeJoin() asserts the ask-root prefix
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        throw new AskStoreError(ASK_ERROR.NOT_FOUND, `ask run not found: ${runId}`);
      }
      throw error;
    }

    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      throw new AskStoreError(ASK_ERROR.PARSE_ERROR, `run.json for ${runId} is not valid JSON`);
    }
    assertAskRunShape(record, { expectAccountId: accountId, expectRunId: runId });

    const parsed = await readEventsFile(dir);
    if (parsed.needsRepair && parsed.clean !== null) {
      await atomicWriteFile(safeJoin(dir, ASK_ARTIFACT.EVENTS), parsed.clean);
    }

    const firstEventSeq = parsed.events[0]?.seq ?? null;
    const lastFileSeq = parsed.events.at(-1)?.seq ?? 0;
    const lastSeq = Math.max(record.lastEventSeq, lastFileSeq);
    const prunedThroughSeq =
      firstEventSeq !== null
        ? firstEventSeq - 1
        : record.lastEventSeq > 0
          ? record.lastEventSeq
          : 0;

    const state = {
      accountId,
      runId,
      dir,
      record,
      lastSeq,
      lastFileSeq,
      firstEventSeq,
      firstEventAtMs: parsed.events[0] ? Date.parse(parsed.events[0].at) : null,
      prunedThroughSeq,
      eventBytes: parsed.needsRepair && parsed.clean !== null ? byteLength(parsed.clean) : parsed.size,
      dirty: false,
      lastMetaFlushAt: 0,
      eventsSinceMetaFlush: 0,
      metaTimer: null,
      lastPruneAt: 0,
    };
    if (record.lastEventSeq !== lastSeq) {
      record.lastEventSeq = lastSeq;
      state.dirty = true;
    }
    states.set(key, state);
    return state;
  }

  async function appendEventToState(state, event) {
    if (isTerminalStatus(state.record.status)) {
      throw new AskStoreError(
        ASK_ERROR.INVALID_TRANSITION,
        `cannot append an event to a ${state.record.status} ask run`,
      );
    }
    const { type, payload } = normalizeEventInput(event);
    const at = nowIso();
    const seq = state.lastSeq + 1;
    const stored = { seq, type, at, data: { ...payload, seq } };

    await appendFile(eventsFile(state.accountId, state.runId), serializeEvent(stored), "utf8"); // NOSONAR path-traversal: accountId/runId are validated single path segments; safeJoin() asserts the ask-root prefix
    state.lastSeq = seq;
    state.lastFileSeq = seq;
    state.eventBytes += byteLength(serializeEvent(stored));
    if (state.firstEventSeq === null) {
      state.firstEventSeq = seq;
      state.firstEventAtMs = Date.parse(at);
    }
    state.record.lastEventSeq = seq;
    if (state.record.status === ASK_STATUS.QUEUED) {
      state.record.status = ASK_STATUS.RUNNING;
      state.record.startedAt = at;
      state.dirty = true;
      // The queued → running transition is durable immediately.
      await writeRunSnapshot(state);
    } else {
      state.dirty = true;
      state.eventsSinceMetaFlush += 1;
      await maybePersistSnapshot(state);
    }
    await maybePrune(state);
    return clone(stored);
  }

  /**
   * Drop events older than the retention window, then drop the oldest events
   * until the file fits the byte cap. Always keeps the newest event.
   */
  async function pruneState(state, { at = nowMs() } = {}) {
    const parsed = await readEventsFile(state.dir);
    const cutoff = at - eventRetentionMs;
    let start = 0;
    while (start < parsed.events.length) {
      const eventTime = Date.parse(parsed.events[start].at);
      if (Number.isFinite(eventTime) && eventTime < cutoff) start += 1;
      else break;
    }

    const serialized = parsed.events.map(serializeEvent);
    let bytes = 0;
    for (let index = start; index < serialized.length; index += 1) {
      bytes += byteLength(serialized[index]);
    }
    while (bytes > maxEventBytes && serialized.length - start > 1) {
      bytes -= byteLength(serialized[start]);
      start += 1;
    }

    const kept = parsed.events.slice(start);
    const removed = parsed.events.length - kept.length;
    const removedThrough =
      start > 0 ? parsed.events[start - 1].seq : state.prunedThroughSeq;
    let rewritten = parsed.needsRepair;
    if (removed > 0 || rewritten) {
      await atomicWriteFile(safeJoin(state.dir, ASK_ARTIFACT.EVENTS), serializeEvents(kept));
      rewritten = false;
    }
    state.firstEventSeq = kept[0]?.seq ?? null;
    state.firstEventAtMs = kept[0] ? Date.parse(kept[0].at) : null;
    state.prunedThroughSeq = Math.max(state.prunedThroughSeq, removedThrough);
    state.eventBytes = bytes;
    state.lastFileSeq = kept.at(-1)?.seq ?? 0;
    state.lastPruneAt = at;
    return {
      accountId: state.accountId,
      runId: state.runId,
      removed,
      retained: kept.length,
      oldestSeq: kept[0]?.seq ?? null,
      lastEventSeq: state.lastSeq,
      bytes: state.eventBytes,
    };
  }

  async function maybePrune(state) {
    if (state.lastFileSeq === 0) return null;
    const at = nowMs();
    const aged =
      state.firstEventAtMs !== null && at - state.firstEventAtMs >= eventRetentionMs;
    if (!aged && state.eventBytes <= maxEventBytes) return null;
    if (at - state.lastPruneAt < eventFlushIntervalMs && state.eventBytes <= maxEventBytes) {
      return null;
    }
    return pruneState(state, { at });
  }

  async function readEventsFromState(state, since) {
    await flushSnapshot(state);
    await maybePrune(state);
    const parsed = await readEventsFile(state.dir);
    if (parsed.needsRepair && parsed.clean !== null) {
      await atomicWriteFile(safeJoin(state.dir, ASK_ARTIFACT.EVENTS), parsed.clean);
    }

    if (since > state.lastSeq) return [];
    if (state.prunedThroughSeq > 0 && since <= state.prunedThroughSeq) {
      throw new AskStoreError(
        ASK_ERROR.EVENTS_EXPIRED,
        `events before seq ${state.prunedThroughSeq + 1} have expired for ${state.runId}`,
        {
          since,
          oldestAvailableSeq:
            state.firstEventSeq ?? (state.lastSeq > 0 ? state.lastSeq + 1 : 1),
          lastEventSeq: state.lastSeq,
        },
      );
    }
    return parsed.events.filter((event) => event.seq >= since).map(clone);
  }

  async function createAskRun(input) {
    const accountId = input?.accountId;
    const runId = input?.runId;
    assertAccountId(accountId);
    assertRunId(runId);
    const key = stateKey(accountId, runId);

    return withKey(key, async () => {
      const dir = runDir(accountId, runId);
      let exists = false;
      try {
        await stat(safeJoin(dir, ASK_ARTIFACT.RUN)); // NOSONAR path-traversal: accountId/runId are validated single path segments; safeJoin() asserts the ask-root prefix
        exists = true;
      } catch (error) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
      }
      if (exists) {
        throw new AskStoreError(ASK_ERROR.CONFLICT, `ask run already exists: ${runId}`);
      }
      await mkdir(dir, { recursive: true }); // NOSONAR path-traversal: accountId/runId are validated single path segments; safeJoin() asserts the ask-root prefix
      // A run.json-less directory (interrupted create) must not inherit events.
      await rm(safeJoin(dir, ASK_ARTIFACT.EVENTS), { force: true }); // NOSONAR path-traversal: accountId/runId are validated single path segments; safeJoin() asserts the ask-root prefix

      const createdAt = nowIso();
      const record = buildRunRecord({ accountId, runId, createdAt, model: input?.model });
      assertAskRunShape(record, { expectAccountId: accountId, expectRunId: runId });
      await atomicWriteFile(
        safeJoin(dir, ASK_ARTIFACT.RUN),
        `${JSON.stringify(record, null, 2)}\n`,
      );
      await atomicWriteFile(safeJoin(dir, ASK_ARTIFACT.EVENTS), "");

      const state = {
        accountId,
        runId,
        dir,
        record,
        lastSeq: 0,
        lastFileSeq: 0,
        firstEventSeq: null,
        firstEventAtMs: null,
        prunedThroughSeq: 0,
        eventBytes: 0,
        dirty: false,
        lastMetaFlushAt: 0,
        eventsSinceMetaFlush: 0,
        metaTimer: null,
        lastPruneAt: 0,
      };
      states.set(key, state);
      return clone(record);
    });
  }

  async function startAskRun(accountId, runId, { startedAt } = {}) {
    return withRunLock(accountId, runId, async () => {
      const state = await loadState(accountId, runId);
      if (state.record.status === ASK_STATUS.QUEUED) {
        state.record.status = ASK_STATUS.RUNNING;
        state.record.startedAt = startedAt ?? nowIso();
        state.dirty = true;
        clearMetaTimer(state);
        await writeRunSnapshot(state);
      } else if (state.record.status !== ASK_STATUS.RUNNING) {
        throw new AskStoreError(
          ASK_ERROR.INVALID_TRANSITION,
          `cannot start a ${state.record.status} ask run`,
        );
      }
      return clone(state.record);
    });
  }

  async function appendEvent(accountId, runId, event, terminal) {
    assertAccountId(accountId);
    assertRunId(runId);
    return withRunLock(accountId, runId, async () => {
      const state = await loadState(accountId, runId);
      // The public end frame deliberately omits the full answer. Checkpoint
      // it privately first so recovery does not depend on pruned deltas.
      if (terminal && !isTerminalStatus(state.record.status) &&
          (event.type === ASK_EVENT.DONE || event.type === ASK_EVENT.ERROR)) {
        if (typeof terminal.answer === "string") state.record.answer = terminal.answer;
        if (isPlainObject(terminal.usage)) state.record.usage = clone(terminal.usage);
        if (terminal.cancelledBy) state.record.cancelledBy = terminal.cancelledBy;
        clearMetaTimer(state);
        await writeRunSnapshot(state);
      }
      return appendEventToState(state, event);
    });
  }

  async function markDetached(accountId, runId, { at } = {}) {
    return withRunLock(accountId, runId, async () => {
      const state = await loadState(accountId, runId);
      if (state.record.status !== ASK_STATUS.RUNNING) {
        throw new AskStoreError(
          ASK_ERROR.INVALID_TRANSITION,
          `cannot detach a ${state.record.status} ask run`,
        );
      }
      const detachedAt = at ?? nowIso();
      if (!isIsoTimestamp(detachedAt)) {
        throw new AskStoreError(ASK_ERROR.INVALID_REQUEST, "detachedAt must be an ISO timestamp");
      }
      state.record.detachedAt = detachedAt;
      state.dirty = true;
      clearMetaTimer(state);
      await writeRunSnapshot(state);
      return clone(state.record);
    });
  }

  async function clearDetached(accountId, runId) {
    return withRunLock(accountId, runId, async () => {
      const state = await loadState(accountId, runId);
      if (state.record.detachedAt !== null) {
        state.record.detachedAt = null;
        state.dirty = true;
        clearMetaTimer(state);
        await writeRunSnapshot(state);
      }
      return clone(state.record);
    });
  }

  async function finalizeAskRun(accountId, runId, fields = {}) {
    assertAccountId(accountId);
    assertRunId(runId);
    const input = fields ?? {};
    return withRunLock(accountId, runId, async () => {
      const state = await loadState(accountId, runId);
      const { record } = state;
      if (isTerminalStatus(record.status)) {
        throw new AskStoreError(
          ASK_ERROR.INVALID_TRANSITION,
          `ask run ${runId} is already ${record.status}`,
        );
      }
      const status = input.status;
      const terminalStatuses = new Set([
        ASK_STATUS.DONE,
        ASK_STATUS.ERROR,
        ASK_STATUS.CANCELLED,
      ]);
      if (!terminalStatuses.has(status)) {
        throw new AskStoreError(
          ASK_ERROR.INVALID_REQUEST,
          "finalizeAskRun requires status done, error or cancelled",
        );
      }
      if (status === ASK_STATUS.DONE && record.status !== ASK_STATUS.RUNNING) {
        throw new AskStoreError(
          ASK_ERROR.INVALID_TRANSITION,
          "an ask run must be running before it can be done",
        );
      }

      if (input.answer !== undefined && input.answer !== null && typeof input.answer !== "string") {
        throw new AskStoreError(ASK_ERROR.INVALID_REQUEST, "answer must be a string or null");
      }
      if (input.usage !== undefined && input.usage !== null && !isPlainObject(input.usage)) {
        throw new AskStoreError(ASK_ERROR.INVALID_REQUEST, "usage must be an object or null");
      }
      if (
        input.cancelledBy !== undefined &&
        input.cancelledBy !== null &&
        (typeof input.cancelledBy !== "string" || !input.cancelledBy)
      ) {
        throw new AskStoreError(
          ASK_ERROR.INVALID_REQUEST,
          "cancelledBy must be a non-empty string or null",
        );
      }

      let finishReason;
      if (status === ASK_STATUS.DONE) {
        finishReason = input.finishReason ?? ASK_FINISH_REASON.STOP;
        if (
          finishReason !== ASK_FINISH_REASON.STOP &&
          finishReason !== ASK_FINISH_REASON.LENGTH
        ) {
          throw new AskStoreError(
            ASK_ERROR.INVALID_REQUEST,
            "a done ask run can only finish with stop or length",
          );
        }
      } else if (status === ASK_STATUS.ERROR) {
        finishReason = ASK_FINISH_REASON.ERROR;
      } else {
        finishReason = ASK_FINISH_REASON.CANCELLED;
      }

      const endedAt = input.endedAt ?? nowIso();
      if (!isIsoTimestamp(endedAt)) {
        throw new AskStoreError(ASK_ERROR.INVALID_REQUEST, "endedAt must be an ISO timestamp");
      }

      clearMetaTimer(state);
      record.status = status;
      record.finishReason = finishReason;
      record.answer = input.answer === undefined ? record.answer : input.answer;
      record.usage = input.usage === undefined ? record.usage : input.usage;
      record.cancelledBy =
        status === ASK_STATUS.CANCELLED
          ? (input.cancelledBy ?? record.cancelledBy ?? null)
          : null;
      record.endedAt = endedAt;
      state.dirty = true;
      await writeRunSnapshot(state);
      await maybePrune(state);
      return clone(record);
    });
  }

  async function readAskRun(accountId, runId) {
    assertAccountId(accountId);
    assertRunId(runId);
    return withRunLock(accountId, runId, async () => {
      const state = await loadState(accountId, runId);
      return clone(state.record);
    });
  }

  /**
   * Return events with `seq >= since` (inclusive). A caller resuming from the
   * SSE `Last-Event-ID: N` should pass `N + 1`. `since > lastEventSeq` is an
   * empty replay, not an error; `since` inside an already-pruned interval
   * throws `EVENTS_EXPIRED` so the HTTP layer can answer 410.
   */
  async function readEvents(accountId, runId, options = {}) {
    assertAccountId(accountId);
    assertRunId(runId);
    let since = 0;
    if (typeof options === "number") since = options;
    else if (options && options.since !== undefined) since = options.since;
    if (!Number.isInteger(since) || since < 0) {
      throw new AskStoreError(
        ASK_ERROR.INVALID_REQUEST,
        "since must be a non-negative integer",
      );
    }
    return withRunLock(accountId, runId, async () => {
      const state = await loadState(accountId, runId);
      return readEventsFromState(state, since);
    });
  }

  /**
   * Permanently remove a run directory (metadata + event log). Idempotent: a
   * missing run is `{ deleted: false }`, not an error, so conversation deletion
   * can clean up a run that the retention path already removed.
   */
  async function deleteAskRun(accountId, runId) {
    assertAccountId(accountId);
    assertRunId(runId);
    return withRunLock(accountId, runId, async () => {
      const key = stateKey(accountId, runId);
      const state = states.get(key);
      if (state?.metaTimer) clearTimeout(state.metaTimer);
      states.delete(key);
      const dir = runDir(accountId, runId);
      try {
        await rm(dir, { recursive: true, force: true });
        return { accountId, runId, deleted: true };
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
          return { accountId, runId, deleted: false };
        }
        throw error;
      }
    });
  }

  async function pruneEvents(accountId, runId) {
    if (accountId !== undefined || runId !== undefined) {
      assertAccountId(accountId);
      assertRunId(runId);
      return withRunLock(accountId, runId, async () => {
        const state = await loadState(accountId, runId);
        await flushSnapshot(state);
        return pruneState(state);
      });
    }

    let accounts;
    try {
      accounts = await readdir(rootDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    const summaries = [];
    for (const accountEntry of accounts) {
      if (!accountEntry.isDirectory() || !isValidAccountId(accountEntry.name)) continue;
      let runs;
      try {
        runs = await readdir(safeJoin(rootDir, accountEntry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const runEntry of runs) {
        if (!runEntry.isDirectory() || !isValidAskRunId(runEntry.name)) continue;
        try {
          const summary = await withRunLock(accountEntry.name, runEntry.name, async () => {
            const state = await loadState(accountEntry.name, runEntry.name);
            await flushSnapshot(state);
            return pruneState(state);
          });
          summaries.push(summary);
        } catch {
          // A corrupt/foreign directory must not break the sweep.
        }
      }
    }
    return summaries;
  }

  async function recoverInterruptedRuns() {
    let accounts;
    try {
      accounts = await readdir(rootDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    const recovered = [];
    for (const accountEntry of accounts) {
      if (!accountEntry.isDirectory() || !isValidAccountId(accountEntry.name)) continue;
      let runs;
      try {
        runs = await readdir(safeJoin(rootDir, accountEntry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const runEntry of runs) {
        if (!runEntry.isDirectory() || !isValidAskRunId(runEntry.name)) continue;
        const accountId = accountEntry.name;
        const runId = runEntry.name;
        try {
          const record = await withRunLock(accountId, runId, async () => {
            const state = await loadState(accountId, runId);
            if (isTerminalStatus(state.record.status)) return null;

            const { events } = await readEventsFile(state.dir);
            let last = events.at(-1);
            if (last?.type !== ASK_EVENT.DONE && last?.type !== ASK_EVENT.ERROR) {
              last = await appendEventToState(state, {
                type: ASK_EVENT.ERROR,
                data: {
                  code: "UPSTREAM_FAILED",
                  message: "run interrupted by process restart",
                  retryable: true,
                },
              });
            } else if (state.record.answer === null && events[0]?.seq === 1) {
              // Old writers stored no checkpoint. Only replay unpruned text.
              state.record.answer = events.filter((event) => event.type === ASK_EVENT.DELTA)
                .map((event) => typeof event.data.text === "string" ? event.data.text : "").join("");
            }
            if (last.type === ASK_EVENT.DONE) {
              state.record.status = ASK_STATUS.DONE;
              state.record.finishReason = last.data.finishReason === ASK_FINISH_REASON.LENGTH
                ? ASK_FINISH_REASON.LENGTH : ASK_FINISH_REASON.STOP;
              if (isPlainObject(last.data.usage)) state.record.usage = last.data.usage;
            } else if (last.data.code === "CANCELLED") {
              state.record.status = ASK_STATUS.CANCELLED;
              state.record.finishReason = ASK_FINISH_REASON.CANCELLED;
            } else {
              state.record.status = ASK_STATUS.ERROR;
              state.record.finishReason = ASK_FINISH_REASON.ERROR;
            }
            state.record.endedAt = last.at;
            state.dirty = true;
            clearMetaTimer(state);
            await writeRunSnapshot(state);
            await maybePrune(state);
            return state.record;
          });
          if (record) recovered.push(clone(record));
        } catch {
          // Leave unreadable/interrupted directories for a later explicit check.
        }
      }
    }
    return recovered;
  }

  return {
    rootDir,
    now: clock,
    runDir,
    createAskRun,
    startAskRun,
    appendEvent,
    markDetached,
    clearDetached,
    finalizeAskRun,
    readAskRun,
    readEvents,
    pruneEvents,
    deleteAskRun,
    recoverInterruptedRuns,
    flush,
  };
}
