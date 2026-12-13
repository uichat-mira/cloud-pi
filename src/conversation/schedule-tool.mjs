/**
 * Governed schedule-creation tool for conversation runs (AGT-130).
 *
 * The model may propose a plan, but the account and the result destination are
 * bound by the verified conversation caller. The tool only translates a small
 * common-frequency vocabulary into the scheduler's cron/once shape; quota,
 * minimum interval, token ceiling and cross-account isolation stay in the
 * account schedule service.
 */
import { Type } from "@earendil-works/pi-ai";

export const SCHEDULE_CREATE_TOOL_NAME = "schedule_create";

export const SCHEDULE_FREQUENCIES = Object.freeze([
  "daily",
  "weekdays",
  "weekly",
  "hourly",
  "every_5_minutes",
  "once",
]);

function failure(message, code) {
  return {
    isError: true,
    content: [{ type: "text", text: `schedule_create: ${message}` }],
    details: { error: code ?? "schedule_create_failed" },
  };
}

function parseTime(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

function cronFor(frequency, { time, weekday } = {}) {
  const clock = time === undefined ? { hour: 9, minute: 0 } : parseTime(time);
  if (!clock) throw new Error("time must be HH:mm");
  switch (frequency) {
    case "daily":
      return `${clock.minute} ${clock.hour} * * *`;
    case "weekdays":
      return `${clock.minute} ${clock.hour} * * 1-5`;
    case "weekly": {
      const day = weekday === undefined ? 1 : Number(weekday);
      if (!Number.isInteger(day) || day < 0 || day > 6) throw new Error("weekday must be 0 (Sunday) to 6");
      return `${clock.minute} ${clock.hour} * * ${day}`;
    }
    case "hourly":
      return `${clock.minute} * * * *`;
    case "every_5_minutes":
      return "*/5 * * * *";
    default:
      throw new Error("frequency is not supported");
  }
}

/**
 * @param {object} options
 * @param {object} options.schedules `createAccountScheduleService()` instance
 * @param {string} options.accountId verified account id
 * @param {string} options.conversationId the current conversation (result target)
 */
export function createScheduleCreateTool({ schedules, accountId, conversationId } = {}) {
  if (!schedules || typeof schedules.create !== "function") {
    throw new TypeError("createScheduleCreateTool requires the account schedule service");
  }
  if (typeof accountId !== "string" || accountId.length === 0) {
    throw new TypeError("createScheduleCreateTool requires an accountId");
  }

  return {
    name: SCHEDULE_CREATE_TOOL_NAME,
    label: "Create a recurring plan",
    description:
      "Create one account-scoped scheduled research plan. Use only when the user explicitly asks for a recurring or future task. " +
      "The result is delivered to this conversation. Do not create plans for one-off questions.",
    promptSnippet: "Create a recurring research plan at a common frequency",
    parameters: Type.Object({
      topic: Type.String({ minLength: 1, maxLength: 2_000, description: "What to research each time." }),
      name: Type.Optional(Type.String({ maxLength: 200, description: "A short plan title." })),
      goal: Type.Optional(Type.String({ maxLength: 4_000, description: "Optional research goal." })),
      frequency: Type.String({
        enum: [...SCHEDULE_FREQUENCIES],
        description: "One of the supported simple frequencies.",
      }),
      time: Type.Optional(Type.String({ description: "Local time HH:mm for daily/weekly/hourly plans." })),
      weekday: Type.Optional(Type.String({ description: "0 (Sunday) to 6 for weekly plans." })),
      onceAt: Type.Optional(
        Type.String({ description: "Local YYYY-MM-DDTHH:mm for a one-time plan." }),
      ),
      timezone: Type.Optional(
        Type.String({ description: "IANA time zone; defaults to Asia/Shanghai." }),
      ),
    }),
    async execute(_toolCallId, params = {}) {
      try {
        if (!SCHEDULE_FREQUENCIES.includes(params.frequency)) {
          return failure("frequency is not supported", "invalid_frequency");
        }
        const timezone = typeof params.timezone === "string" && params.timezone.trim()
          ? params.timezone.trim()
          : "Asia/Shanghai";
        const request = {
          topic: params.topic,
          ...(typeof params.goal === "string" && params.goal.trim() ? { goal: params.goal.trim() } : {}),
        };
        let input;
        if (params.frequency === "once") {
          if (typeof params.onceAt !== "string" || !params.onceAt.trim()) {
            return failure("onceAt is required for a one-time plan", "invalid_once_at");
          }
          input = {
            name: params.name,
            kind: "once",
            timezone,
            at: params.onceAt.trim(),
            request,
          };
        } else {
          input = {
            name: params.name,
            kind: "recurring",
            timezone,
            cron: cronFor(params.frequency, { time: params.time, weekday: params.weekday }),
            request,
          };
        }
        const schedule = await schedules.create(accountId, input, { conversationId });
        return {
          content: [
            {
              type: "text",
              text: `created plan ${schedule.scheduleId} (${schedule.kind}); next run ${schedule.nextRunAt ?? "not scheduled"}`,
            },
          ],
          details: {
            scheduleId: schedule.scheduleId,
            kind: schedule.kind,
            nextRunAt: schedule.nextRunAt,
            status: schedule.status,
          },
        };
      } catch (error) {
        return failure(error?.message ?? "could not create the plan", error?.code);
      }
    },
  };
}
