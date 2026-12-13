/**
 * Account-facing schedule service (AGT-130).
 *
 * The scheduler core is account-aware but deliberately has no idea what a Web
 * account or a conversation is. This service is the thin policy layer that:
 *
 *   - binds every call to one verified `accountId` (never a body field);
 *   - defaults a schedule's result destination to a conversation owned by that
 *     account, creating a dedicated "定时任务" conversation when necessary;
 *   - rejects a caller-named conversation that belongs to somebody else with
 *     the same 404 that a missing schedule/conversation produces.
 *
 * It does not run research and does not persist a second copy of schedule state.
 */
import { SchedulerError, SCHEDULER_ERROR } from "./contracts.mjs";

const RESULT_CONVERSATION_TITLE = "定时任务";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function notFound(message) {
  return new SchedulerError(SCHEDULER_ERROR.NOT_FOUND, message);
}

/**
 * @param {object} options
 * @param {object} options.scheduler account-aware scheduler instance
 * @param {object|(() => object|null)} [options.conversation] conversation service
 *   (or a getter, to avoid a composition cycle with the schedule tool)
 * @param {() => Date} [options.now]
 */
export function createAccountScheduleService({ scheduler, conversation = null, now = () => new Date() } = {}) {
  if (!scheduler) throw new TypeError("createAccountScheduleService requires a scheduler");
  const clock = typeof now === "function" ? now : () => new Date(now);
  const getConversation = typeof conversation === "function"
    ? conversation
    : () => conversation;

  async function assertOwnedConversation(accountId, conversationId) {
    const service = getConversation();
    if (!service) {
      throw new SchedulerError(
        SCHEDULER_ERROR.BUSY,
        "conversation delivery is not configured; a result destination cannot be verified",
      );
    }
    try {
      await service.getConversation(conversationId, { accountId });
    } catch (error) {
      if (error?.code === SCHEDULER_ERROR.NOT_FOUND) throw notFound("conversation not found");
      throw error;
    }
    return conversationId;
  }

  async function findResultConversation(accountId) {
    const service = getConversation();
    if (!service) {
      throw new SchedulerError(
        SCHEDULER_ERROR.BUSY,
        "conversation delivery is not configured; a result destination cannot be created",
      );
    }
    const page = await service.listConversations({ limit: "50" }, { accountId });
    const existing = page.conversations.find((entry) => entry.title === RESULT_CONVERSATION_TITLE);
    if (existing) return existing.conversationId;
    const created = await service.createConversation(
      { title: RESULT_CONVERSATION_TITLE },
      { accountId },
    );
    return created.conversationId;
  }

  /**
   * Attach the default account-conversation destination and validate every
   * caller-supplied conversation target before it reaches the scheduler.
   */
  async function withConversationTargets(accountId, deliveryTargets, { preferredConversationId } = {}) {
    const targets = deliveryTargets === undefined || deliveryTargets === null ? [] : deliveryTargets;
    if (!Array.isArray(targets)) {
      throw new SchedulerError(SCHEDULER_ERROR.INVALID_REQUEST, "deliveryTargets must be an array");
    }
    const result = targets.map((target) => ({ ...target }));
    const conversationTargets = result.filter((target) => target?.type === "conversation");
    const service = getConversation();
    if (!service) {
      // The direct AGT-034 admin composition predates conversations. It can
      // still create owner schedules without a conversation destination, but a
      // caller-named destination cannot be verified and is refused.
      if (conversationTargets.length > 0) {
        throw new SchedulerError(
          SCHEDULER_ERROR.BUSY,
          "conversation delivery is not configured; a result destination cannot be verified",
        );
      }
      return result;
    }

    for (const target of conversationTargets) {
      await assertOwnedConversation(accountId, target.id);
    }

    if (preferredConversationId !== undefined && preferredConversationId !== null) {
      await assertOwnedConversation(accountId, preferredConversationId);
      if (!conversationTargets.some((target) => target.id === preferredConversationId)) {
        result.push({ type: "conversation", id: preferredConversationId, label: "当前会话" });
      }
      return result;
    }

    if (conversationTargets.length === 0) {
      const conversationId = await findResultConversation(accountId);
      result.push({ type: "conversation", id: conversationId, label: RESULT_CONVERSATION_TITLE });
    }
    return result;
  }

  return {
    list(accountId) {
      return scheduler.listSchedules({ accountId });
    },

    get(accountId, scheduleId) {
      return scheduler.getSchedule(scheduleId, { accountId });
    },

    async create(accountId, body, { conversationId } = {}) {
      if (!isPlainObject(body)) {
        throw new SchedulerError(SCHEDULER_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      const deliveryTargets = await withConversationTargets(accountId, body.deliveryTargets, {
        preferredConversationId: conversationId,
      });
      return await scheduler.createSchedule({ ...body, accountId, deliveryTargets });
    },

    async update(accountId, scheduleId, body) {
      if (!isPlainObject(body)) {
        throw new SchedulerError(SCHEDULER_ERROR.INVALID_REQUEST, "request body must be a JSON object");
      }
      const patch = { ...body };
      if ("deliveryTargets" in patch) {
        patch.deliveryTargets = await withConversationTargets(accountId, patch.deliveryTargets);
      }
      return await scheduler.updateSchedule(scheduleId, patch, { accountId });
    },

    delete(accountId, scheduleId) {
      return scheduler.deleteSchedule(scheduleId, { accountId });
    },

    pause(accountId, scheduleId) {
      return scheduler.pause(scheduleId, { accountId });
    },

    enable(accountId, scheduleId) {
      return scheduler.enable(scheduleId, { accountId });
    },

    runNow(accountId, scheduleId) {
      return scheduler.runNow(scheduleId, { accountId });
    },

    cancel(accountId, scheduleId, reason) {
      return scheduler.cancel(scheduleId, reason, { accountId });
    },

    /** Test/diagnostic helper: the account's default result conversation title. */
    resultConversationTitle: RESULT_CONVERSATION_TITLE,
    now: () => clock(),
  };
}
