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
import { createAccountScheduleService } from "../scheduler/account-service.mjs";
import { OAUTH_CSRF_COOKIE, readCookie } from "../mira/oauth.mjs";
import { listResearchRuns, readResearchRun } from "../research/index.mjs";
import { API_ERROR, ApiError } from "./contracts.mjs";
import { isInstanceTicketBearer } from "./instance-auth.mjs";
import { toDeliveryView, toReportView, toRunView, toScheduleView, toTriggerView } from "./views.mjs";

export const DELIVERY_UNAVAILABLE_MESSAGE =
  "delivery status reader is not configured; use the AGT-033 delivering scheduler composition root";

export const ASK_UNAVAILABLE_MESSAGE =
  "ask service is not configured; wire the AGT-102 event store and AGT-027 runtime";

export const CONVERSATION_UNAVAILABLE_MESSAGE =
  "conversation service is not configured; wire the AGT-117 stores and ask service";

export const INSTANCE_AUTH_UNAVAILABLE_MESSAGE =
  "instance ticket verification is not configured";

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

function unauthenticated(message) {
  return new ApiError(API_ERROR.UNAUTHENTICATED, message);
}

/**
 * A write authenticated by the same-origin browser session must prove both its
 * origin and its double-submit CSRF token. Legacy sessions issued before the
 * CSRF cookie existed keep working (the browser cannot strip a domain cookie),
 * but every new login sets one.
 */
function browserWriteAllowed(headers, publicOrigin) {
  const origin = headers?.origin;
  if (typeof origin !== "string" || origin !== publicOrigin) return false;
  const cookieToken = readCookie(headers?.cookie, OAUTH_CSRF_COOKIE);
  if (!cookieToken) return true;
  const headerToken = headers?.["x-csrf-token"];
  return typeof headerToken === "string" && headerToken === cookieToken;
}

/**
 * Resolve a browser session cookie to its verified subject. Returns `null` when
 * no browser session is configured or the cookie is absent/invalid; a present
 * cookie that fails a write check is a hard 403 before any side effect.
 */
async function resolveBrowserAccount(headers, { browserSession, publicOrigin, write }) {
  if (!browserSession || typeof browserSession.authenticate !== "function") return null;
  const result = await browserSession.authenticate(headers);
  if (!result?.ok) return null;
  if (write && !browserWriteAllowed(headers, publicOrigin)) {
    throw new ApiError(API_ERROR.FORBIDDEN, "origin or csrf token was rejected");
  }
  if (typeof result.accountId !== "string" || !isValidAccountId(result.accountId)) return null;
  return result.accountId;
}

/**
 * Shared authentication for conversation/memory and their ask run reads.
 *
 * Identity sources, in order: a Mira ID instance ticket (native client) and a
 * same-origin browser session cookie (Web). A bare Cloud Session is rejected,
 * an account header is ignored, and a missing credential is always 401.
 */
async function conversationAccount(headers, { instanceAuth, browserSession, publicOrigin, write }) {
  const authorization = headers?.authorization;
  if (authorization !== undefined) {
    if (!isJwtBearer(headers)) {
      throw unauthenticated("a valid Mira ID instance ticket or browser session is required");
    }
    return await resolveInstanceTicketAccount(headers, instanceAuth);
  }
  const browserAccount = await resolveBrowserAccount(headers, { browserSession, publicOrigin, write });
  if (browserAccount) return browserAccount;
  throw unauthenticated("a valid Mira ID instance ticket or browser session is required");
}

/**
 * Identity for the account-scoped schedule surface (AGT-130).
 *
 * A browser session (Web) and an instance ticket (native client) bind the
 * account directly. The owner gateway's internal account header remains the
 * fallback for the loopback owner composition, but it is never preferred over
 * a real credential and is only reachable on loopback.
 */
async function scheduleAccount(headers, { instanceAuth, browserSession, publicOrigin, write }) {
  if (isJwtBearer(headers)) {
    return await resolveInstanceTicketAccount(headers, instanceAuth);
  }
  const browserAccount = await resolveBrowserAccount(headers, { browserSession, publicOrigin, write });
  if (browserAccount) return browserAccount;
  const headerAccount = resolveAskAccount(headers, { required: false });
  if (headerAccount) return headerAccount;
  // The AGT-034 direct admin composition has no account subsystem at all; keep
  // its loopback-only behavior confined to that explicit shape. A composition
  // that configured a ticket verifier or browser session must authenticate.
  if (!instanceAuth && !browserSession) return "owner";
  throw unauthenticated("a valid Mira ID instance ticket or browser session is required");
}

/** Conversation endpoints accept only a Mira ID instance ticket. */
async function resolveInstanceTicketAccount(headers, instanceAuth) {
  if (!instanceAuth || typeof instanceAuth.authenticate !== "function") {
    throw new ApiError(API_ERROR.BUSY, INSTANCE_AUTH_UNAVAILABLE_MESSAGE);
  }
  const authorization = headers?.authorization;
  const result = await instanceAuth.authenticate(authorization);
  if (!result?.ok) {
    throw new ApiError(
      result?.status === 403 ? API_ERROR.FORBIDDEN : API_ERROR.UNAUTHENTICATED,
      "a valid Mira ID instance ticket is required",
    );
  }
  // `sub` is the only identity source; it must also be a safe path segment.
  if (typeof result.accountId !== "string" || !isValidAccountId(result.accountId)) {
    throw new ApiError(API_ERROR.UNAUTHENTICATED, "a valid Mira ID instance ticket is required");
  }
  return result.accountId;
}

function isJwtBearer(headers) {
  return isInstanceTicketBearer(headers?.authorization);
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
  conversation = null,
  instanceAuth = null,
  browserSession = null,
  imBindings = null,
  accountSchedules = null,
  ownerAccountId = null,
  publicOrigin = "https://pi.6260381.xyz",
} = {}) {
  if (!scheduler || typeof scheduler.listSchedules !== "function") {
    throw new TypeError("createApiController requires a scheduler instance");
  }
  const clock = typeof now === "function" ? now : () => new Date(now);
  const researchReadOptions = { rootDir: runsDir, env };
  const schedules = accountSchedules ?? createAccountScheduleService({
    scheduler,
    conversation: () => conversation,
    now: clock,
  });

  function requireAsk() {
    if (!ask) throw new ApiError(API_ERROR.BUSY, ASK_UNAVAILABLE_MESSAGE);
    return ask;
  }

  function requireConversation() {
    if (!conversation) throw new ApiError(API_ERROR.BUSY, CONVERSATION_UNAVAILABLE_MESSAGE);
    return conversation;
  }

  function requireImBindings() {
    if (!imBindings) throw new ApiError(API_ERROR.BUSY, "IM binding service is not configured");
    return imBindings;
  }

  function mapImBindingError(error) {
    const imCode = typeof error?.code === "string" ? error.code : "";
    const summary = typeof error?.summary === "string" && error.summary ? error.summary : undefined;
    switch (imCode) {
      case "unsupported_platform":
        return new ApiError(API_ERROR.INVALID_REQUEST, "unsupported IM platform", { details: { imCode } });
      case "platform_not_token":
        return new ApiError(API_ERROR.INVALID_REQUEST, "this IM platform does not use one-time binding tokens", {
          details: { imCode },
        });
      case "platform_not_qr":
        return new ApiError(API_ERROR.INVALID_REQUEST, "this IM platform does not use QR binding", {
          details: { imCode },
        });
      case "invalid_app_id":
        return new ApiError(API_ERROR.INVALID_REQUEST, "appId must be a Feishu app id starting with cli_", {
          details: { imCode, hint: "飞书应用 ID 必须以 cli_ 开头。" },
        });
      case "already_bound":
        return new ApiError(API_ERROR.CONFLICT, "this IM platform is already bound", { details: { imCode } });
      case "registration_in_progress":
        return new ApiError(API_ERROR.CONFLICT, "a Feishu registration is already in progress", {
          details: { imCode, hint: "已有进行中的飞书扫码注册，请完成或等待过期后再试。" },
        });
      case "qr_not_found":
        return new ApiError(API_ERROR.NOT_FOUND, "QR binding session not found", { details: { imCode } });
      case "invalid_task":
        return new ApiError(API_ERROR.INVALID_REQUEST, "a valid QR task id is required", { details: { imCode } });
      case "invalid_registration":
        return new ApiError(API_ERROR.INVALID_REQUEST, "a valid registration id is required", {
          details: { imCode, hint: "飞书扫码注册 ID 无效。" },
        });
      case "sidecar_not_configured":
        return new ApiError(
          API_ERROR.BUSY,
          "the octop-gateway sidecar is not configured",
          {
            details: {
              imCode,
              hint: "服务端未配置 octop-gateway：需要设置 CLOUD_AGENT_OCTOP_URL 与 CLOUD_AGENT_OCTOP_SECRET，并部署 deploy/octop-gateway。",
            },
          },
        );
      case "sidecar_unreachable":
        return new ApiError(API_ERROR.BUSY, "the octop-gateway sidecar is unreachable", {
          details: {
            imCode,
            hint: "octop-gateway 已配置但连不上，请确认 sidecar 正在运行（检查 CLOUD_AGENT_OCTOP_URL）。",
            ...(summary ? { summary } : {}),
          },
        });
      case "sidecar_rejected":
        return new ApiError(API_ERROR.BUSY, "the octop-gateway sidecar rejected the request", {
          details: {
            imCode,
            hint: "octop-gateway 拒绝了请求，请检查 CLOUD_AGENT_OCTOP_SECRET 与 OCTOP_BRIDGE_SECRET 是否一致。",
            ...(summary ? { summary } : {}),
          },
        });
      case "not_configured":
        return new ApiError(API_ERROR.BUSY, "the native IM transport is not configured", {
          details: {
            imCode,
            hint: "服务端未启用原生 QQ/微信扫码：请确认已安装原生依赖且 CLOUD_AGENT_IM_TRANSPORT=native。",
            ...(summary ? { summary } : {}),
          },
        });
      case "unreachable":
        return new ApiError(API_ERROR.BUSY, "the IM platform QR service is unreachable", {
          details: {
            imCode,
            hint: "无法连接 IM 平台扫码服务，请检查主机网络或代理后重试。",
            ...(summary ? { summary } : {}),
          },
        });
      case "upstream_rejected":
        return new ApiError(API_ERROR.BUSY, "the IM platform rejected the QR request", {
          details: {
            imCode,
            hint: "IM 平台拒绝了扫码请求，请稍后重试或重新生成二维码。",
            ...(summary ? { summary } : {}),
          },
        });
      case "feishu_registration_unavailable":
        return new ApiError(API_ERROR.BUSY, "Feishu QR registration is not available", {
          details: { imCode, hint: "服务端未启用飞书扫码注册能力。" },
        });
      case "invalid_response":
      case "invalid_credentials":
      case "qr_failed":
      case "sidecar_error":
        return new ApiError(API_ERROR.BUSY, "the IM binding sidecar could not complete the request", {
          details: {
            imCode: imCode === "sidecar_error" ? "sidecar_error" : imCode,
            hint:
              imCode === "invalid_credentials"
                ? "平台返回的扫码结果缺少可用凭证，请重新扫码。"
                : "sidecar 未能完成扫码请求，请稍后重试。",
            ...(summary ? { summary } : {}),
          },
        });
      default:
        return error;
    }
  }

  /**
   * Ask reads/streams/cancels may be reached either through the owner gateway
   * (trusted account header) or directly by the conversation client (instance
   * ticket). A ticket always wins and ignores the header.
   */
  async function askAccountForRequest(headers, { write = false } = {}) {
    const authorization = headers?.authorization;
    if (authorization !== undefined) {
      if (isJwtBearer(headers)) return await resolveInstanceTicketAccount(headers, instanceAuth);
      // A present but non-ticket bearer (for example a bare `mcs_v1` session) is
      // rejected instead of silently falling back to the gateway header.
      throw new ApiError(API_ERROR.UNAUTHENTICATED, "a valid Mira ID instance ticket is required");
    }
    const browserAccount = await resolveBrowserAccount(headers, { browserSession, publicOrigin, write });
    if (browserAccount) return browserAccount;
    return resolveAskAccount(headers, { required: requireAskAccountHeader });
  }

  function conversationAccountFor(headers, write) {
    return conversationAccount(headers, { instanceAuth, browserSession, publicOrigin, write });
  }

  const configuredModelOwner =
    (typeof ownerAccountId === "string" && ownerAccountId.trim()) ||
    (typeof env.CLOUD_AGENT_OWNER_ACCOUNT_ID === "string" && env.CLOUD_AGENT_OWNER_ACCOUNT_ID.trim()) ||
    null;

  /**
   * Model administration is a maintainer surface. It reuses the same verified
   * browser session / instance ticket as conversations and only adds the owner
   * comparison; it does not introduce a second authentication scheme. A direct
   * loopback composition without an owner or authenticator stays open, matching
   * the existing AGT-034 local-only API.
   */
  async function requireModelAdmin(headers, { write = true } = {}) {
    // The owner gateway may forward a verified Cloud Session as its internal
    // account header (the same trusted loopback header ask/schedules use); a
    // direct loopback composition has no other credential. A ticket or browser
    // cookie always wins so a request cannot downgrade to a header.
    const hasCredential = headers?.authorization !== undefined || headers?.cookie !== undefined;
    const accountId = hasCredential
      ? await conversationAccountFor(headers, write)
      : resolveAskAccount(headers, { required: false });
    if (!accountId) {
      throw unauthenticated("a valid Mira ID instance ticket, browser session or owner header is required");
    }
    if (configuredModelOwner && accountId !== configuredModelOwner) {
      throw new ApiError(API_ERROR.FORBIDDEN, "maintainer identity is required for model administration");
    }
    return accountId;
  }

  return {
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

    async listSchedules({ headers = {} } = {}) {
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: false,
      });
      const items = (await schedules.list(accountId)).map((schedule) => toScheduleView(schedule));
      return { schedules: items, count: items.length };
    },

    async getSchedule(scheduleId, { headers = {} } = {}) {
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: false,
      });
      const schedule = await schedules.get(accountId, scheduleId);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async createSchedule(body, { headers = {} } = {}) {
      if (!isObject(body)) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: true,
      });
      // A body field can never choose the owning account.
      const input = { ...body };
      delete input.accountId;
      const schedule = await schedules.create(accountId, input);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async updateSchedule(scheduleId, body, { headers = {} } = {}) {
      if (!isObject(body)) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: true,
      });
      const patch = { ...body };
      delete patch.accountId;
      const schedule = await schedules.update(accountId, scheduleId, patch);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async deleteSchedule(scheduleId, { headers = {} } = {}) {
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: true,
      });
      const result = await schedules.delete(accountId, scheduleId);
      return { scheduleId: result.scheduleId, deleted: result.deleted === true };
    },

    async pause(scheduleId, { headers = {} } = {}) {
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: true,
      });
      const schedule = await schedules.pause(accountId, scheduleId);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async enable(scheduleId, { headers = {} } = {}) {
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: true,
      });
      const schedule = await schedules.enable(accountId, scheduleId);
      return { schedule: toScheduleView(schedule, { includeTriggers: true }) };
    },

    async runNow(scheduleId, { headers = {} } = {}) {
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: true,
      });
      // The Scheduler owns the trigger/lease. Its promise resolves when the
      // triggered run reaches a terminal state, so the console receives the
      // real outcome (runId/status) instead of an optimistic "accepted".
      const trigger = await schedules.runNow(accountId, scheduleId);
      const schedule = await schedules.get(accountId, scheduleId);
      return {
        scheduleId,
        trigger: toTriggerView(trigger),
        schedule: toScheduleView(schedule),
      };
    },

    async cancel(scheduleId, { headers = {} } = {}) {
      const accountId = await scheduleAccount(headers, {
        instanceAuth,
        browserSession,
        publicOrigin,
        write: true,
      });
      // Existence first: `cancel` only knows about live controllers.
      await schedules.get(accountId, scheduleId);
      const cancelled = schedules.cancel(accountId, scheduleId, "cancelled via local management API");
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
      const accountId = await askAccountForRequest(headers);
      return await requireAsk().get(runId, { accountId });
    },

    async openAskEvents(runId, { method = "GET", headers = {}, body } = {}) {
      const accountId = await askAccountForRequest(headers, { write: String(method).toUpperCase() === "POST" });
      const since = resolveSince({ method, headers, body });
      return await requireAsk().openEvents(runId, { since, accountId });
    },

    async cancelAsk(runId, { headers = {} } = {}) {
      const accountId = await askAccountForRequest(headers, { write: true });
      return await requireAsk().cancel(runId, { accountId });
    },

    async createConversation(body, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      return await requireConversation().createConversation(body, { accountId });
    },

    async listConversations(query, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, false);
      return await requireConversation().listConversations(query, { accountId });
    },

    async getConversation(conversationId, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, false);
      return await requireConversation().getConversation(conversationId, { accountId });
    },

    async renameConversation(conversationId, body, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      return await requireConversation().renameConversation(conversationId, body, { accountId });
    },

    async deleteConversation(conversationId, query, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      return await requireConversation().deleteConversation(conversationId, query, { accountId });
    },

    async listConversationMessages(conversationId, query, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, false);
      return await requireConversation().listMessages(conversationId, query, { accountId });
    },

    async appendConversationMessage(conversationId, body, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      return await requireConversation().appendMessage(conversationId, body, { accountId });
    },

    async createConversationAttachment(conversationId, { rawBody, contentType } = {}, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      return await requireConversation().createAttachment(conversationId, { rawBody, contentType }, { accountId });
    },

    async getConversationAttachmentContent(conversationId, attachmentId, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, false);
      return await requireConversation().getAttachmentContent(conversationId, attachmentId, { accountId });
    },

    async listImBindings(_query, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, false);
      try {
        return await requireImBindings().listBindings({ accountId });
      } catch (error) {
        throw mapImBindingError(error);
      }
    },

    async createImBindToken(body, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      if (body !== undefined && body !== null && !isObject(body)) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      const platform = body?.platform ?? "feishu";
      try {
        return await requireImBindings().createBindToken({ accountId, platform });
      } catch (error) {
        throw mapImBindingError(error);
      }
    },

    async startImQrBinding(body, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      if (body !== undefined && body !== null && !isObject(body)) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      try {
        return await requireImBindings().startQrBind({ accountId, platform: body?.platform });
      } catch (error) {
        throw mapImBindingError(error);
      }
    },

    async pollImQrBinding(body, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      if (!isObject(body)) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      try {
        return await requireImBindings().pollQrBind({
          accountId,
          platform: body.platform,
          taskId: body.taskId,
        });
      } catch (error) {
        throw mapImBindingError(error);
      }
    },

    async startImFeishuQr(body, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      if (body !== undefined && body !== null && !isObject(body)) {
        throw new ApiError(API_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      try {
        return await requireImBindings().startFeishuQr({ accountId, appId: body?.appId });
      } catch (error) {
        throw mapImBindingError(error);
      }
    },

    async getImFeishuQr(registrationId, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, false);
      try {
        return await requireImBindings().getFeishuQr({ accountId, registrationId });
      } catch (error) {
        throw mapImBindingError(error);
      }
    },

    async deleteImBinding(platform, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      try {
        return await requireImBindings().unbind({ accountId, platform });
      } catch (error) {
        throw mapImBindingError(error);
      }
    },

    async listMemory(query, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, false);
      return await requireConversation().listMemory(query, { accountId });
    },

    async listModels({ headers = {} } = {}, query = {}) {
      const includeDisabled = query?.includeDisabled === "1" || query?.includeDisabled === "true";
      if (includeDisabled) {
        await requireModelAdmin(headers, { write: false });
        return await requireConversation().listAdminModels();
      }
      await conversationAccountFor(headers, false);
      return await requireConversation().listModels();
    },

    async createModel(body, { headers = {} } = {}) {
      await requireModelAdmin(headers, { write: true });
      return await requireConversation().createModel(body);
    },

    async updateModel(modelId, body, { headers = {} } = {}) {
      await requireModelAdmin(headers, { write: true });
      return await requireConversation().updateModel(modelId, body);
    },

    async deleteModel(modelId, { headers = {} } = {}) {
      await requireModelAdmin(headers, { write: true });
      return await requireConversation().deleteModel(modelId);
    },

    async discoverModels(body, { headers = {} } = {}) {
      await requireModelAdmin(headers, { write: true });
      return await requireConversation().discoverModels(body);
    },

    async deleteMemory(memoryId, { headers = {} } = {}) {
      const accountId = await conversationAccountFor(headers, true);
      return await requireConversation().deleteMemory(memoryId, { accountId });
    },

    logger,
  };
}
