/**
 * Per-account Ask admission quotas (AGT-105).
 *
 * The contract (docs/architecture/ask-sse-v1.md §6) fixes four gates:
 *
 *   - at most 3 in-flight runs per account (a detached run still counts);
 *   - at most 10 admissions per rolling minute;
 *   - at most 500,000,000 tokens per account per UTC day;
 *   - at most 2,000,000,000 tokens per organization per UTC day (fallback).
 *
 * All four are enforced *before* a run is created. A grant is a concurrency
 * slot, not a connection count: the caller must release it when the run reaches
 * a terminal state (including the detach-grace `cancelled` terminal), never when
 * an SSE connection merely closes. Counting connections would let a client
 * reconnect its way past the concurrency gate.
 *
 * Daily usage is the only durable state. It is persisted to
 * `<CLOUD_AGENT_STATE_DIR>/ask/quota/usage.json` so a process restart cannot
 * reset the budget. Concurrency and rate windows are intentionally in-memory:
 * this is a single-instance quota, documented as such and not a distributed
 * limiter.
 *
 * Time is injected. The module never sleeps; rate windows advance only when the
 * supplied clock advances.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../fs/atomic.mjs";
import { resolveAskRoot } from "./store.mjs";

export const ASK_QUOTA_DEFAULTS = Object.freeze({
  maxConcurrent: 3,
  rateLimit: 10,
  rateWindowMs: 60_000,
  dailyTokenBudget: 500_000_000,
  orgDailyTokenBudget: 2_000_000_000,
  /** No run has a fixed lifetime, so the concurrency hint is deliberately generic. */
  concurrencyRetryAfterMs: 1_000,
  orgId: "default",
});

export const ASK_QUOTA_ERROR = Object.freeze({
  CONCURRENCY_LIMIT: "concurrency_limit",
  RATE_LIMITED: "rate_limited",
  BUDGET_EXCEEDED: "budget_exceeded",
});

export const ASK_QUOTA_STATE_FILE = "usage.json";

/** Stable failure with an optional `retryAfterMs`; never contains user content. */
export class AskQuotaError extends Error {
  constructor(code, message, { retryAfterMs } = {}) {
    super(message);
    this.name = "AskQuotaError";
    this.code = code;
    this.retryable = code !== ASK_QUOTA_ERROR.BUDGET_EXCEEDED;
    if (Number.isFinite(retryAfterMs)) {
      this.retryAfterMs = Math.max(1, Math.ceil(retryAfterMs));
    }
  }
}

function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

function positiveInteger(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return value;
}

function assertUsage(value, label) {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`ask quota state is corrupt: ${label} must be a non-negative number`);
  }
  return value;
}

function parseState(raw) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || typeof parsed.day !== "string") {
    throw new Error("ask quota state is corrupt: missing day");
  }
  const accounts = new Map();
  const orgs = new Map();
  for (const [id, tokens] of Object.entries(parsed.accounts ?? {})) {
    accounts.set(id, assertUsage(tokens, `accounts.${id}`));
  }
  for (const [id, tokens] of Object.entries(parsed.orgs ?? {})) {
    orgs.set(id, assertUsage(tokens, `orgs.${id}`));
  }
  return { day: parsed.day, accounts, orgs };
}

/** Deterministic code-unit ordering for opaque account/org keys. */
function compareKeys(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function serializeState(state) {
  const accounts = {};
  for (const id of [...state.accounts.keys()].sort(compareKeys)) accounts[id] = state.accounts.get(id);
  const orgs = {};
  for (const id of [...state.orgs.keys()].sort(compareKeys)) orgs[id] = state.orgs.get(id);
  return `${JSON.stringify({ version: 1, day: state.day, accounts, orgs }, null, 2)}\n`;
}

/**
 * Create one quota instance.
 *
 * @param {{
 *   stateDir?: string,
 *   env?: Record<string,string>,
 *   filePath?: string,
 *   persist?: boolean,
 *   now?: () => Date,
 *   maxConcurrent?: number,
 *   rateLimit?: number,
 *   rateWindowMs?: number,
 *   dailyTokenBudget?: number,
 *   orgDailyTokenBudget?: number,
 *   orgId?: string,
 *   concurrencyRetryAfterMs?: number,
 * }} [options]
 */
export function createAskQuota({
  stateDir,
  env = process.env,
  filePath,
  persist = true,
  now = () => new Date(),
  maxConcurrent = ASK_QUOTA_DEFAULTS.maxConcurrent,
  rateLimit = ASK_QUOTA_DEFAULTS.rateLimit,
  rateWindowMs = ASK_QUOTA_DEFAULTS.rateWindowMs,
  dailyTokenBudget = ASK_QUOTA_DEFAULTS.dailyTokenBudget,
  orgDailyTokenBudget = ASK_QUOTA_DEFAULTS.orgDailyTokenBudget,
  orgId: defaultOrgId = ASK_QUOTA_DEFAULTS.orgId,
  concurrencyRetryAfterMs = ASK_QUOTA_DEFAULTS.concurrencyRetryAfterMs,
} = {}) {
  const clock = typeof now === "function" ? now : () => new Date(now);
  const maxConcurrentLimit = positiveInteger(maxConcurrent, ASK_QUOTA_DEFAULTS.maxConcurrent, "maxConcurrent");
  const rateLimitCount = positiveInteger(rateLimit, ASK_QUOTA_DEFAULTS.rateLimit, "rateLimit");
  const rateWindow = positiveInteger(rateWindowMs, ASK_QUOTA_DEFAULTS.rateWindowMs, "rateWindowMs");
  const accountBudget = nonNegativeInteger(
    dailyTokenBudget,
    ASK_QUOTA_DEFAULTS.dailyTokenBudget,
    "dailyTokenBudget",
  );
  const orgBudget = nonNegativeInteger(
    orgDailyTokenBudget,
    ASK_QUOTA_DEFAULTS.orgDailyTokenBudget,
    "orgDailyTokenBudget",
  );
  const retryHint = positiveInteger(
    concurrencyRetryAfterMs,
    ASK_QUOTA_DEFAULTS.concurrencyRetryAfterMs,
    "concurrencyRetryAfterMs",
  );
  if (typeof defaultOrgId !== "string" || defaultOrgId.length === 0) {
    throw new TypeError("orgId must be a non-empty string");
  }

  const rootDir = resolveAskRoot({ stateDir, env });
  const stateFile = filePath ?? join(rootDir, "quota", ASK_QUOTA_STATE_FILE);

  /** @type {Map<string, number>} accountId → in-flight grants */
  const active = new Map();
  /** @type {Map<string, number[]>} accountId → admission timestamps within the window */
  const rateHistory = new Map();
  let usage = { day: utcDay(clock()), accounts: new Map(), orgs: new Map() };
  let writeChain = Promise.resolve();

  const ready = (async () => {
    if (!persist) return;
    let raw;
    try {
      raw = await readFile(stateFile, "utf8"); // NOSONAR path-traversal: stateFile is an absolute, module-owned path
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
      throw error;
    }
    if (raw.trim().length === 0) return;
    usage = parseState(raw);
  })();

  function ensureCurrentDay() {
    const day = utcDay(clock());
    if (usage.day === day) return;
    usage = { day, accounts: new Map(), orgs: new Map() };
  }

  function accountTotal(accountId) {
    return usage.accounts.get(accountId) ?? 0;
  }

  function orgTotal(orgId) {
    return usage.orgs.get(orgId) ?? 0;
  }

  function persistUsage() {
    if (!persist) return Promise.resolve();
    const snapshot = serializeState(usage);
    // Serialize writes so two completions cannot interleave and lose a total.
    // A failed write is surfaced to its caller but never poisons later writes.
    writeChain = writeChain.catch(() => {}).then(() => atomicWriteFile(stateFile, snapshot));
    return writeChain;
  }

  function pruneRate(accountId, at) {
    const history = rateHistory.get(accountId) ?? [];
    const kept = history.filter((timestamp) => at - timestamp < rateWindow);
    rateHistory.set(accountId, kept);
    return kept;
  }

  function assertAccount(accountId) {
    if (typeof accountId !== "string" || accountId.length === 0) {
      throw new TypeError("quota requires a non-empty accountId");
    }
  }

  /**
   * Reserve one concurrency slot for an account. The checks run in contract
   * order — concurrency, then rate, then budget — and the slot/rate timestamp
   * are committed only after all three pass, so a rejected request holds
   * nothing.
   *
   * @param {{ accountId: string, orgId?: string, at?: Date|number }} input
   */
  async function acquire({ accountId, orgId = defaultOrgId, at } = {}) {
    assertAccount(accountId);
    await ready;
    const nowMs = at === undefined ? clock().getTime() : at instanceof Date ? at.getTime() : Number(at);
    if (!Number.isFinite(nowMs)) throw new TypeError("at must be a valid date");
    ensureCurrentDay();

    const inFlight = active.get(accountId) ?? 0;
    if (inFlight >= maxConcurrentLimit) {
      throw new AskQuotaError(
        ASK_QUOTA_ERROR.CONCURRENCY_LIMIT,
        `account already has ${inFlight} in-flight ask runs (limit ${maxConcurrentLimit})`,
        { retryAfterMs: retryHint },
      );
    }

    const history = pruneRate(accountId, nowMs);
    if (history.length >= rateLimitCount) {
      const oldestThatMustExpire = history[history.length - rateLimitCount];
      const retryAfterMs = Math.max(1, rateWindow - (nowMs - oldestThatMustExpire));
      throw new AskQuotaError(
        ASK_QUOTA_ERROR.RATE_LIMITED,
        `account exceeded ${rateLimitCount} ask requests per ${Math.round(rateWindow / 1000)}s`,
        { retryAfterMs },
      );
    }

    if (accountTotal(accountId) >= accountBudget) {
      throw new AskQuotaError(
        ASK_QUOTA_ERROR.BUDGET_EXCEEDED,
        "account daily token budget is exhausted",
      );
    }
    if (orgTotal(orgId) >= orgBudget) {
      throw new AskQuotaError(
        ASK_QUOTA_ERROR.BUDGET_EXCEEDED,
        "organization daily token budget is exhausted",
      );
    }

    active.set(accountId, inFlight + 1);
    history.push(nowMs);
    rateHistory.set(accountId, history);

    let released = false;
    const grant = {
      accountId,
      orgId,
      get released() {
        return released;
      },
      release() {
        if (released) return;
        released = true;
        const remaining = (active.get(accountId) ?? 1) - 1;
        if (remaining > 0) active.set(accountId, remaining);
        else active.delete(accountId);
      },
    };
    return grant;
  }

  function release(grant) {
    grant?.release?.();
  }

  /**
   * Add a run's token usage to the account and organization daily totals and
   * persist before resolving.
   *
   * @param {{ accountId: string, orgId?: string, tokens: number, at?: Date|number }} input
   */
  async function recordUsage({ accountId, orgId = defaultOrgId, tokens, at } = {}) {
    assertAccount(accountId);
    if (!Number.isFinite(tokens) || tokens < 0) {
      throw new TypeError("tokens must be a non-negative number");
    }
    if (tokens === 0) return;
    await ready;
    if (at !== undefined) {
      const atMs = at instanceof Date ? at.getTime() : Number(at);
      if (!Number.isFinite(atMs)) throw new TypeError("at must be a valid date");
      const day = utcDay(new Date(atMs));
      if (usage.day !== day) usage = { day, accounts: new Map(), orgs: new Map() };
    } else {
      ensureCurrentDay();
    }
    usage.accounts.set(accountId, accountTotal(accountId) + tokens);
    usage.orgs.set(orgId, orgTotal(orgId) + tokens);
    await persistUsage();
  }

  /** Diagnostics: current counters without mutating them. */
  async function snapshot({ accountId, orgId = defaultOrgId } = {}) {
    await ready;
    ensureCurrentDay();
    return {
      day: usage.day,
      inFlight: accountId === undefined ? null : (active.get(accountId) ?? 0),
      accountTokens: accountId === undefined ? null : accountTotal(accountId),
      orgTokens: orgTotal(orgId),
    };
  }

  return {
    stateFile,
    rootDir,
    now: clock,
    acquire,
    release,
    recordUsage,
    snapshot,
    ready,
  };
}
