import { ERROR_CODE, ENV as RESEARCH_ENV, RUN_STATUS, isErrorCode } from "../research/contracts.mjs";
import { loadAgentRuntimePort } from "../research/port.mjs";
import { readResearchRun, startResearch } from "../research/index.mjs";

function researchFailure(code, runId = null) {
  return {
    status: RUN_STATUS.FAILED,
    runId,
    report: null,
    reportUnavailable: false,
    sources: null,
    durationMs: 0,
    error: { code: isErrorCode(code) ? code : ERROR_CODE.INTERNAL_ERROR },
  };
}

function researchCancelled(runId = null) {
  return {
    status: RUN_STATUS.CANCELLED,
    runId,
    report: null,
    reportUnavailable: false,
    sources: null,
    durationMs: 0,
    error: { code: ERROR_CODE.ABORTED },
  };
}

/**
 * Run explicit IM research through the existing AGT-028 executor.
 *
 * Contract:
 *  - one `/research` command starts at most one real `startResearch()` run;
 *  - runs from different chats are bounded by `maxConcurrent` (default 1), and
 *    the research runtime is assembled lazily through the AGT-027 port;
 *  - the channel's AbortSignal is passed straight through to the executor, so
 *    `/stop` makes the persisted run reach the real `cancelled` terminal state;
 *  - the reply body comes from the persisted report via `readResearchRun()`;
 *    reading or replying can never change the research terminal status;
 *  - without a research runtime the run fails closed (`runtime_unavailable`)
 *    and no private account/MCP capability is invented.
 *
 * @param {object} [options]
 * @param {Record<string,string>} [options.env] configuration source
 * @param {string} [options.rootDir] artifact root override
 * @param {object} [options.researchDeps] `{ runtimePort?, toolLayer?, rootDir?, env?, logger? }`
 * @param {number} [options.maxConcurrent] across-chat research cap (1-4)
 * @param {Function} [options.loadPort] AGT-027 port loader injection (tests)
 * @param {Function} [options.startResearchFn] executor entry injection (T2 boundary tests only)
 * @param {Function} [options.readRunFn] run reader injection (tests)
 * @param {Function} [options.log] structured diagnostic sink
 */
export function createImResearchRunner({
  channel,
  defaultConcurrency = 1,
  env = process.env,
  rootDir,
  researchDeps = {},
  maxConcurrent,
  loadPort = loadAgentRuntimePort,
  startResearchFn = startResearch,
  readRunFn = readResearchRun,
  log = () => {},
} = {}) {
  const runEnv = researchDeps.env ?? env;
  const resolvedRootDir = rootDir ?? researchDeps.rootDir;
  const limit = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? Math.min(maxConcurrent, 4) : defaultConcurrency;

  let active = 0;
  /** @type {Array<{resolve:Function, cleanup:Function}>} */
  const waiters = [];
  let portPromise = null;
  let disposed = false;

  function makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = waiters.shift();
      if (next) {
        next.cleanup();
        next.resolve(makeRelease());
      } else {
        active -= 1;
      }
    };
  }

  /**
   * Acquire one cross-chat research slot. Resolves with a release function, or
   * null when the caller aborted while waiting (no run may start then).
   */
  function acquireSlot(signal) {
    if (signal?.aborted) return Promise.resolve(null);
    if (active < limit) {
      active += 1;
      return Promise.resolve(makeRelease());
    }
    return new Promise((resolve) => {
      const waiter = {
        resolve,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      };
      const onAbort = () => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        resolve(null);
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      waiters.push(waiter);
    });
  }

  async function getPort() {
    if (researchDeps.runtimePort) return researchDeps.runtimePort;
    if (!portPromise) {
      const moduleSpecifier = runEnv[RESEARCH_ENV.AGENT_RUNTIME_MODULE];
      portPromise = (async () => await loadPort({ moduleSpecifier }))();
    }
    return await portPromise;
  }

  return {
    maxConcurrent: limit,

    /**
     * @param {{topic:string, signal?:AbortSignal, chatId?:string, messageId?:string}} input
     * @returns {Promise<{status:string, runId:string|null, report:string|null,
     *   reportUnavailable:boolean, sources:number|null, durationMs:number,
     *   error:{code:string}|null}>}
     */
    async runResearch({ topic, signal } = {}) {
      if (disposed) return researchFailure(ERROR_CODE.RUNTIME_UNAVAILABLE);
      const normalizedTopic = typeof topic === "string" ? topic.trim() : "";
      if (normalizedTopic.length === 0) return researchFailure(ERROR_CODE.INVALID_REQUEST);

      // IM chat is open to everyone, but Guanlan is an owner-delegated private
      // service. The public /research entry has no trusted Cloud Account
      // identity: never let it inherit a configured private MCP credential.
      // Scheduled owner-controlled research uses a separate runner.
      if (typeof runEnv.GUANLAN_MCP_URL === "string" && runEnv.GUANLAN_MCP_URL.trim()) {
        log({ level: "warn", event: `${channel}_research_private_tool_blocked` });
        return researchFailure(ERROR_CODE.RUNTIME_UNAVAILABLE);
      }

      // The executor always receives an AbortSignal, even when a caller (e.g. a
      // non-channel caller) does not pass one.
      const runSignal = signal ?? new AbortController().signal;
      const release = await acquireSlot(runSignal);
      if (!release) return researchCancelled();

      let runId = null;
      try {
        if (runSignal.aborted) return researchCancelled();

        let runtimePort;
        try {
          runtimePort = await getPort();
        } catch (error) {
          log({
            level: "error",
            event: `${channel}_research_runtime_unavailable`,
            code: String(error?.code ?? error?.name ?? "error"),
          });
          return researchFailure(error?.code ?? ERROR_CODE.RUNTIME_UNAVAILABLE);
        }

        if (runSignal.aborted) return researchCancelled();

        // Only the public research entry point runs here: no executor copy, no
        // model assembly, no account/MCP tool can be added by this adapter.
        const deps = {
          ...researchDeps,
          env: runEnv,
          runtimePort,
          signal: runSignal,
          ...(resolvedRootDir ? { rootDir: resolvedRootDir } : {}),
        };
        const started = await startResearchFn({ topic: normalizedTopic }, deps);
        if (!started || typeof started.runId !== "string" || !started.runId) {
          return researchFailure(ERROR_CODE.INTERNAL_ERROR);
        }
        runId = started.runId;
        if (!started.done || typeof started.done.then !== "function") {
          return researchFailure(ERROR_CODE.INTERNAL_ERROR, runId);
        }

        const record = await started.done;
        const status = typeof record?.status === "string" ? record.status : RUN_STATUS.FAILED;
        const errors = Array.isArray(record?.errors) ? record.errors : [];
        const errorCode =
          errors.find((entry) => isErrorCode(entry?.code))?.code ??
          (isErrorCode(record?.runtime?.error?.code) ? record.runtime.error.code : null);

        let report = null;
        let reportUnavailable = false;
        let sources = null;
        if (status === RUN_STATUS.COMPLETED || status === RUN_STATUS.COMPLETED_WITH_ERRORS) {
          try {
            const read = await readRunFn(runId, {
              ...(resolvedRootDir ? { rootDir: resolvedRootDir } : {}),
              env: runEnv,
            });
            report = typeof read?.report === "string" ? read.report : null;
            sources = Array.isArray(read?.sources) ? read.sources.length : null;
          } catch {
            // A missing/unreadable report is a reply problem, not a run failure.
            reportUnavailable = true;
          }
        }

        log({
          level: "info",
          event: `${channel}_research_run_finished`,
          runId,
          status,
          durationMs: Number.isFinite(record?.durationMs) ? record.durationMs : undefined,
        });

        return {
          status,
          runId,
          report,
          reportUnavailable,
          sources,
          durationMs: Number.isFinite(record?.durationMs) ? record.durationMs : 0,
          error: errorCode ? { code: errorCode } : null,
        };
      } catch (error) {
        if (runSignal.aborted || error?.name === "AbortError") {
          return { ...researchCancelled(runId) };
        }
        log({
          level: "error",
          event: `${channel}_research_run_failed`,
          runId: runId ?? undefined,
          code: String(error?.code ?? error?.name ?? "error"),
        });
        return researchFailure(error?.code ?? ERROR_CODE.INTERNAL_ERROR, runId);
      } finally {
        release();
      }
    },

    /** Number of research runs currently holding a slot (observability/tests). */
    get activeRunCount() {
      return active;
    },

    async dispose() {
      disposed = true;
      portPromise = null;
    },
  };
}
