/**
 * Controller for the Cloud Pi local management API.
 *
 * Every method delegates to the owning module:
 *
 *   schedules  → the existing Scheduler public methods (`createScheduler()`);
 *   runs       → the existing Research `listResearchRuns()` / `readResearchRun()`.
 *
 * There is no local cache, index or copy of task/run state. Responses are
 * projections from `views.mjs`, so the HTTP layer cannot return an internal
 * record (paths, transcript, environment) verbatim.
 */
import { isValidAccountId } from "../ask/store.mjs";
import { listResearchRuns, readResearchRun } from "../research/index.mjs";
import { verifyAppCredentials } from "./app-identity.mjs";
import { buildApplicationManifest } from "./application.mjs";
import { API_ERROR, ApiError } from "./contracts.mjs";
import { toDeliveryView, toReportView, toRunView, toScheduleView, toTriggerView } from "./views.mjs";

export const DELIVERY_UNAVAILABLE_MESSAGE =
  "delivery status reader is not configured; use the AGT-033 delivering scheduler composition root";

export const ASK_UNAVAILABLE_MESSAGE =
  "ask service is not configured; wire the AGT-102 event store and AGT-027 runtime";

export const APPLICATION_UNAVAILABLE_MESSAGE =
  "application identity is not configured; start the unified runtime so app-identity.json is loaded";

/** Internal identity header injected by the authenticated owner gateway. */
export const ASK_ACCOUNT_HEADER = "x-cloud-account-id";

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolve the account for one Ask request. Only the gateway's internal header
 * is consulted; any other identity-like header is ignored. In the production
 * composition root a missing header is rejected before the service can see it.
 */
function resolveAskAccount(headers, { required }) {
  const raw = headers?.[ASK_ACCOUNT_HEADER];
  const value = typeof raw === "string" ? raw : undefined;
  if (value === undefined || value === "") {
    if (required) {
      throw new ApiError(API_ERROR.INVALID_REQUEST, `${ASK_ACCOUNT_HEADER} header is required`);
    }
    return undefined;
  }
  // Duplicate headers are joined with ", " by Node; that and any whitespace
  // cannot be part of a single account path segment.
  if (!isValidAccountId(value) || /[\s,]/.test(value)) {
    throw new ApiError(API_ERROR.INVALID_REQUEST, `${ASK_ACCOUNT_HEADER} header is not a valid account id`);
  }
  return value;
}

function parseSinceHeader(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new ApiError(API_ERROR.INVALID_REQUEST, "Last-Event-ID must be a non-negative integer");
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new ApiError(API_ERROR.INVALID_REQUEST, "Last-Event-ID is too large");
  }
  return parsed;
}

function resolveSince({ method, headers, body }) {
  if (method === "POST" && body !== undefined) {
    if (!isObject(body)) {
      throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
    }
    if (body.since !== undefined) {
      if (!Number.isSafeInteger(body.since) || body.since < 0) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "since must be a non-negative integer");
      }
      return body.since;
    }
  }
  return parseSinceHeader(headers?.["last-event-id"]) ?? 0;
}

function parseRunLimit(raw) {
  if (raw === undefined) return 50;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    throw new ApiError(API_ERROR.INVALID_REQUEST, "limit must be a positive integer");
  }
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(API_ERROR.INVALID_REQUEST, "limit must be between 1 and 100");
  }
  return limit;
}

/**
 * @param {object} options
 * @param {object} options.scheduler a `createScheduler()` instance (or a test double)
 * @param {string} [options.runsDir] research run root; resolved by AGT-028 when omitted
 * @param {Record<string,string>} [options.env]
 * @param {() => Date} [options.now]
 * @param {object} [options.logger]
 */
export function createApiController({
  scheduler,
  getRunDelivery,
  runsDir,
  env = process.env,
  now = () => new Date(),
  logger = {},
  ask = null,
  requireAskAccountHeader = true,
  appIdentity = null,
} = {}) {
  if (!scheduler || typeof scheduler.listSchedules !== "function") {
    throw new TypeError("createApiController requires a scheduler instance");
  }
  const clock = typeof now === "function" ? now : () => new Date(now);
  const researchReadOptions = { rootDir: runsDir, env };

  function requireAsk() {
    if (!ask) throw new ApiError(API_ERROR.BUSY, ASK_UNAVAILABLE_MESSAGE);
    return ask;
  }

  function requireApplicationIdentity() {
    if (!appIdentity) throw new ApiError(API_ERROR.BUSY, APPLICATION_UNAVAILABLE_MESSAGE);
    return appIdentity;
  }

  return {
    getApplicationManifest() {
      return buildApplicationManifest({ appId: requireApplicationIdentity().appId });
    },

    verifyRegistration(body) {
      const identity = requireApplicationIdentity();
      if (
        !isObject(body) ||
        typeof body.appId !== "string" ||
        typeof body.appSecret !== "string" ||
        body.appId.length === 0 ||
        body.appSecret.length === 0
      ) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "appId and appSecret are required");
      }
      // Never reveal whether the appId or the appSecret was the wrong half.
      if (!verifyAppCredentials(identity, body)) {
        throw new ApiError(API_ERROR.UNAUTHORIZED, "registration verification failed");
      }
      return { ok: true, appId: identity.appId };
    },

    health() {
      return {
        status: "ok",
        service: "cloud-pi-management-api",
        apiVersion: "v1",
        checkedAt: clock().toISOString(),
      };
    },

    async status() {
      const schedules = await scheduler.listSchedules();
      const byStatus = { active: 0, paused: 0, completed: 0 };
      let activeRuns = 0;
      for (const schedule of schedules) {
        if (Object.prototype.hasOwnProperty.call(byStatus, schedule.status)) byStatus[schedule.status] += 1;
        if (schedule.activeTrigger) activeRuns += 1;
      }
      const runs = await listResearchRuns(researchReadOptions);
      const latest = runs[0] ?? null;
      return {
        apiVersion: "v1",
        checkedAt: clock().toISOString(),
        scheduler: {
          scheduleCount: schedules.length,
          byStatus,
          activeRuns,
          running: activeRuns > 0,
        },
        research: {
          runCount: runs.length,
          latestRun: latest
            ? { runId: latest.runId, status: latest.status, finishedAt: latest.finishedAt ?? null }
            : null,
        },
        capabilities: {
          deliveryStatus: typeof getRunDelivery === "function",
          deliveryReason: typeof getRunDelivery === "function" ? null : DELIVERY_UNAVAILABLE_MESSAGE,
          publicListener: false,
          authentication: "none (loopback-only local API; Cloud Auth delegation is a later card)",
        },
      };
    },

    async listSchedules() {
      const items = (await scheduler.listSchedules()).map((schedule) => toScheduleView(schedule));
      return { schedules: items, count: items.length };
    },

    async getSchedule(scheduleId) {
      const schedule = await scheduler.getSchedule(scheduleId);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async createSchedule(body) {
      if (!isObject(body)) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      const schedule = await scheduler.createSchedule(body);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async updateSchedule(scheduleId, body) {
      if (!isObject(body)) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      const schedule = await scheduler.updateSchedule(scheduleId, body);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async deleteSchedule(scheduleId) {
      const result = await scheduler.deleteSchedule(scheduleId);
      return { scheduleId: result.scheduleId, deleted: result.deleted === true };
    },

    async pause(scheduleId) {
      const schedule = await scheduler.pause(scheduleId);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async enable(scheduleId) {
      const schedule = await scheduler.enable(scheduleId);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async runNow(scheduleId) {
      // The Scheduler owns the trigger/lease. Its promise resolves when the
      // triggered run reaches a terminal state, so the console receives the
      // real outcome (runId/status) instead of an optimistic "accepted".
      const trigger = await scheduler.runNow(scheduleId);
      const schedule = await scheduler.getSchedule(scheduleId);
      return {
        scheduleId,
        trigger: toTriggerView(trigger),
        schedule: toScheduleView(schedule),
      };
    },

    async cancel(scheduleId) {
      // Existence first: `cancel` only knows about live controllers.
      await scheduler.getSchedule(scheduleId);
      const cancelled = scheduler.cancel(scheduleId, "cancelled via local management API");
      if (!cancelled) {
        throw new ApiError(API_ERROR.CONFLICT, `schedule ${scheduleId} has no active run to cancel`);
      }
      return { scheduleId, cancelled: true };
    },

    async listRuns({ limit: rawLimit, scheduleId } = {}) {
      const limit = parseRunLimit(rawLimit);
      let matched;
      let filter = null;
      if (scheduleId !== undefined) {
        // Run linkage comes from the schedule's own audit trail; the run store
        // stays the single source of run records. This card cannot persist
        // scheduleId into the AGT-028 run record (src/research is out of scope),
        // so the filter is explicitly bounded rather than silently truncated.
        let schedule;
        try {
          schedule = await scheduler.getSchedule(scheduleId);
        } catch (error) {
          if (error?.code !== "not_found") throw error;
          // Runs are Research facts; a deleted schedule must not turn their
          // filter into 404. Without a durable link the only honest answer is
          // an explicit empty, incomplete result.
          return {
            runs: [],
            count: 0,
            total: 0,
            limit,
            scheduleId,
            truncated: false,
            filterComplete: false,
            scheduleMissing: true,
            filterReason: "schedule_not_found_no_durable_run_link",
          };
        }
        const triggers = Array.isArray(schedule.triggers) ? schedule.triggers : [];
        const allowed = new Set();
        if (typeof schedule.lastRun?.runId === "string") allowed.add(schedule.lastRun.runId);
        if (typeof schedule.activeTrigger?.runId === "string") allowed.add(schedule.activeTrigger.runId);
        for (const trigger of triggers) {
          if (typeof trigger.runId === "string") allowed.add(trigger.runId);
        }
        const all = await listResearchRuns(researchReadOptions);
        matched = all.filter((run) => allowed.has(run.runId));

        const totalTriggerCount = Number.isFinite(schedule.stats?.triggers)
          ? schedule.stats.triggers
          : triggers.length;
        const omittedTriggerCount = Math.max(0, totalTriggerCount - triggers.length);
        filter = {
          retainedTriggerCount: triggers.length,
          totalTriggerCount,
          omittedTriggerCount,
          truncated: omittedTriggerCount > 0,
        };
      } else {
        matched = await listResearchRuns(researchReadOptions);
      }
      const runs = matched.slice(0, limit).map(toRunView);
      return {
        runs,
        count: runs.length,
        total: matched.length,
        limit,
        scheduleId: scheduleId ?? null,
        ...(filter
          ? {
              truncated: filter.truncated,
              filterComplete: !filter.truncated,
              scheduleFilter: filter,
              filterReason: filter.truncated
                ? "schedule_filter_is_bounded_to_retained_trigger_history"
                : "schedule_filter_covers_retained_trigger_history",
            }
          : {}),
      };
    },

    async getRun(runId) {
      const { run } = await readResearchRun(runId, researchReadOptions);
      return { run: toRunView(run) };
    },

    async getRunReport(runId) {
      const { run, report, sources } = await readResearchRun(runId, researchReadOptions);
      return { report: toReportView(run, report, sources) };
    },

    async getRunDelivery(runId) {
      if (typeof getRunDelivery !== "function") {
        throw new ApiError(API_ERROR.NOT_FOUND, DELIVERY_UNAVAILABLE_MESSAGE);
      }
      // Establish the Research fact first; a nonexistent run is not "none".
      const { run } = await readResearchRun(runId, researchReadOptions);
      const delivery = await getRunDelivery(runId);
      return { delivery: toDeliveryView(delivery, { runId, researchStatus: run.status }) };
    },

    async createAsk(body, { headers = {} } = {}) {
      const accountId = resolveAskAccount(headers, { required: requireAskAccountHeader });
      return await requireAsk().create(body, { accountId });
    },

    async getAsk(runId, { headers = {} } = {}) {
      const accountId = resolveAskAccount(headers, { required: requireAskAccountHeader });
      return await requireAsk().get(runId, { accountId });
    },

    async openAskEvents(runId, { method = "GET", headers = {}, body } = {}) {
      const accountId = resolveAskAccount(headers, { required: requireAskAccountHeader });
      const since = resolveSince({ method, headers, body });
      return await requireAsk().openEvents(runId, { since, accountId });
    },

    async cancelAsk(runId, { headers = {} } = {}) {
      const accountId = resolveAskAccount(headers, { required: requireAskAccountHeader });
      return await requireAsk().cancel(runId, { accountId });
    },

    logger,
  };
}
