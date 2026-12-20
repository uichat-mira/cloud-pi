/**
 * Route table and error mapping for the versioned management API.
 *
 * Routing is deliberately small and explicit: no framework, no middleware
 * stack, no plugin system. A request either matches one `/v1` route or it does
 * not; a matched path with an unsupported method is a stable 405. Errors are
 * mapped to the frozen `API_ERROR` classes and never include a stack trace,
 * absolute path or raw internal message for unexpected failures.
 */
import { RunStoreError } from "../research/index.mjs";
import { SchedulerError } from "../scheduler/index.mjs";
import { ConversationStoreError } from "../conversation/store.mjs";
import { MemoryStoreError } from "../memory/store.mjs";
import { API_ERROR, ApiError, apiErrorRecord } from "./contracts.mjs";

function notFound(message = "route not found") {
  return new ApiError(API_ERROR.NOT_FOUND, message);
}

const ROUTES = [
  { name: "health", method: "GET", pattern: ["v1", "health"], run: (c) => c.health() },
  { name: "status", method: "GET", pattern: ["v1", "status"], run: (c) => c.status() },
  { name: "schedules.list", method: "GET", pattern: ["v1", "schedules"], run: (c, { headers }) => c.listSchedules({ headers }) },
  {
    name: "schedules.create",
    method: "POST",
    pattern: ["v1", "schedules"],
    successStatus: 201,
    run: (c, { body, headers }) => c.createSchedule(body, { headers }),
  },
  {
    name: "schedules.get",
    method: "GET",
    pattern: ["v1", "schedules", ":scheduleId"],
    run: (c, { params, headers }) => c.getSchedule(params.scheduleId, { headers }),
  },
  {
    name: "schedules.update",
    method: "PATCH",
    pattern: ["v1", "schedules", ":scheduleId"],
    run: (c, { params, body, headers }) => c.updateSchedule(params.scheduleId, body, { headers }),
  },
  {
    name: "schedules.delete",
    method: "DELETE",
    pattern: ["v1", "schedules", ":scheduleId"],
    run: (c, { params, headers }) => c.deleteSchedule(params.scheduleId, { headers }),
  },
  {
    name: "schedules.pause",
    method: "POST",
    pattern: ["v1", "schedules", ":scheduleId", "pause"],
    run: (c, { params, headers }) => c.pause(params.scheduleId, { headers }),
  },
  {
    name: "schedules.enable",
    method: "POST",
    pattern: ["v1", "schedules", ":scheduleId", "enable"],
    run: (c, { params, headers }) => c.enable(params.scheduleId, { headers }),
  },
  {
    name: "schedules.runNow",
    method: "POST",
    pattern: ["v1", "schedules", ":scheduleId", "run-now"],
    run: (c, { params, headers }) => c.runNow(params.scheduleId, { headers }),
  },
  {
    name: "schedules.cancel",
    method: "POST",
    pattern: ["v1", "schedules", ":scheduleId", "cancel"],
    run: (c, { params, headers }) => c.cancel(params.scheduleId, { headers }),
  },
  {
    name: "runs.list",
    method: "GET",
    pattern: ["v1", "runs"],
    query: ["limit", "scheduleId"],
    run: (c, { query }) => c.listRuns(query),
  },
  {
    name: "runs.get",
    method: "GET",
    pattern: ["v1", "runs", ":runId"],
    run: (c, { params }) => c.getRun(params.runId),
  },
  {
    name: "runs.report",
    method: "GET",
    pattern: ["v1", "runs", ":runId", "report"],
    run: (c, { params }) => c.getRunReport(params.runId),
  },
  {
    // The optional reader delegates to AGT-033; this route never writes
    // or reimplements the delivery store.
    name: "runs.delivery",
    method: "GET",
    pattern: ["v1", "runs", ":runId", "delivery"],
    run: (c, { params }) => c.getRunDelivery(params.runId),
  },
  {
    name: "ask.create",
    method: "POST",
    pattern: ["v1", "ask"],
    successStatus: 202,
    run: (c, { body, headers }) => c.createAsk(body, { headers }),
  },
  {
    name: "ask.get",
    method: "GET",
    pattern: ["v1", "ask", ":runId"],
    run: (c, { params, headers }) => c.getAsk(params.runId, { headers }),
  },
  {
    name: "ask.events.get",
    method: "GET",
    pattern: ["v1", "ask", ":runId", "events"],
    stream: true,
    run: (c, { params, headers }) => c.openAskEvents(params.runId, { method: "GET", headers }),
  },
  {
    name: "ask.events.post",
    method: "POST",
    pattern: ["v1", "ask", ":runId", "events"],
    stream: true,
    run: (c, { params, headers, body }) => c.openAskEvents(params.runId, { method: "POST", headers, body }),
  },
  {
    name: "ask.cancel",
    method: "POST",
    pattern: ["v1", "ask", ":runId", "cancel"],
    successStatus: 202,
    run: (c, { params, headers }) => c.cancelAsk(params.runId, { headers }),
  },
  {
    name: "models.list",
    method: "GET",
    pattern: ["v1", "models"],
    query: ["includeDisabled"],
    run: (c, { query, headers }) => c.listModels({ headers }, query),
  },
  {
    name: "models.create",
    method: "POST",
    pattern: ["v1", "models"],
    successStatus: 201,
    run: (c, { body, headers }) => c.createModel(body, { headers }),
  },
  {
    name: "models.update",
    method: "PATCH",
    pattern: ["v1", "models", ":modelId"],
    run: (c, { params, body, headers }) => c.updateModel(params.modelId, body, { headers }),
  },
  {
    name: "models.discover",
    method: "POST",
    pattern: ["v1", "models", "discover"],
    run: (c, { body, headers }) => c.discoverModels(body, { headers }),
  },
  {
    name: "models.delete",
    method: "DELETE",
    pattern: ["v1", "models", ":modelId"],
    successStatus: 204,
    empty: true,
    run: async (c, { params, headers }) => {
      await c.deleteModel(params.modelId, { headers });
    },
  },
  {
    name: "conversations.list",
    method: "GET",
    pattern: ["v1", "conversations"],
    query: ["limit", "cursor"],
    run: (c, { query, headers }) => c.listConversations(query, { headers }),
  },
  {
    name: "conversations.create",
    method: "POST",
    pattern: ["v1", "conversations"],
    successStatus: 201,
    run: (c, { body, headers }) => c.createConversation(body, { headers }),
  },
  {
    name: "conversations.get",
    method: "GET",
    pattern: ["v1", "conversations", ":conversationId"],
    run: (c, { params, headers }) => c.getConversation(params.conversationId, { headers }),
  },
  {
    name: "conversations.update",
    method: "PATCH",
    pattern: ["v1", "conversations", ":conversationId"],
    run: (c, { params, body, headers }) => c.renameConversation(params.conversationId, body, { headers }),
  },
  {
    name: "conversations.delete",
    method: "DELETE",
    pattern: ["v1", "conversations", ":conversationId"],
    query: ["cascade"],
    successStatus: 204,
    empty: true,
    run: async (c, { params, query, headers }) => {
      await c.deleteConversation(params.conversationId, query, { headers });
    },
  },
  {
    name: "conversations.messages.list",
    method: "GET",
    pattern: ["v1", "conversations", ":conversationId", "messages"],
    query: ["limit", "before"],
    run: (c, { params, query, headers }) => c.listConversationMessages(params.conversationId, query, { headers }),
  },
  {
    name: "conversations.messages.create",
    method: "POST",
    pattern: ["v1", "conversations", ":conversationId", "messages"],
    successStatus: 202,
    run: (c, { params, body, headers }) => c.appendConversationMessage(params.conversationId, body, { headers }),
  },
  {
    name: "conversations.attachments.create",
    method: "POST",
    pattern: ["v1", "conversations", ":conversationId", "attachments"],
    successStatus: 201,
    run: (c, { params, headers, rawBody, contentType }) =>
      c.createConversationAttachment(params.conversationId, { rawBody, contentType }, { headers }),
  },
  {
    name: "conversations.attachments.content",
    method: "GET",
    pattern: ["v1", "conversations", ":conversationId", "attachments", ":attachmentId", "content"],
    binary: true,
    run: (c, { params, headers }) =>
      c.getConversationAttachmentContent(params.conversationId, params.attachmentId, { headers }),
  },
  {
    name: "memory.list",
    method: "GET",
    pattern: ["v1", "memory"],
    query: ["limit"],
    run: (c, { query, headers }) => c.listMemory(query, { headers }),
  },
  {
    name: "memory.delete",
    method: "DELETE",
    pattern: ["v1", "memory", ":memoryId"],
    successStatus: 204,
    empty: true,
    run: async (c, { params, headers }) => {
      await c.deleteMemory(params.memoryId, { headers });
    },
  },
  {
    name: "im.bindings.list",
    method: "GET",
    pattern: ["v1", "im", "bindings"],
    run: (c, { headers }) => c.listImBindings({}, { headers }),
  },
  {
    name: "im.bindings.token",
    method: "POST",
    pattern: ["v1", "im", "bindings", "token"],
    run: (c, { body, headers }) => c.createImBindToken(body, { headers }),
  },
  {
    name: "im.bindings.qr.start",
    method: "POST",
    pattern: ["v1", "im", "bindings", "qr"],
    run: (c, { body, headers }) => c.startImQrBinding(body, { headers }),
  },
  {
    name: "im.bindings.feishu.qr.start",
    method: "POST",
    pattern: ["v1", "im", "bindings", "feishu", "qr"],
    run: (c, { body, headers }) => c.startImFeishuQr(body, { headers }),
  },
  {
    name: "im.bindings.feishu.qr.status",
    method: "GET",
    pattern: ["v1", "im", "bindings", "feishu", "qr", ":registrationId"],
    run: (c, { params, headers }) => c.getImFeishuQr(params.registrationId, { headers }),
  },
  {
    name: "im.bindings.qr.poll",
    method: "POST",
    pattern: ["v1", "im", "bindings", "qr", "poll"],
    run: (c, { body, headers }) => c.pollImQrBinding(body, { headers }),
  },
  {
    name: "im.bindings.delete",
    method: "DELETE",
    pattern: ["v1", "im", "bindings", ":platform"],
    successStatus: 204,
    empty: true,
    run: async (c, { params, headers }) => {
      await c.deleteImBinding(params.platform, { headers });
    },
  },
];

function decodeSegments(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) {
    throw new ApiError(API_ERROR.INVALID_REQUEST, "malformed request path");
  }
  const raw = pathname.split("/").filter((part) => part.length > 0);
  try {
    return raw.map((part) => decodeURIComponent(part));
  } catch {
    throw new ApiError(API_ERROR.INVALID_REQUEST, "malformed URL encoding in request path");
  }
}

function matchPattern(pattern, segments) {
  if (pattern.length !== segments.length) return null;
  const params = {};
  for (let index = 0; index < pattern.length; index += 1) {
    const expected = pattern[index];
    const actual = segments[index];
    if (expected.startsWith(":")) {
      if (!actual) return null;
      params[expected.slice(1)] = actual;
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

function assertQueryAllowed(route, query) {
  const allowed = new Set(route.query ?? []);
  for (const key of Object.keys(query)) {
    if (!allowed.has(key)) {
      throw new ApiError(API_ERROR.INVALID_REQUEST, `unsupported query parameter: ${key}`);
    }
  }
}

/**
 * Map a thrown value onto the stable API error contract. Only classified
 * messages are returned; unexpected errors become a generic `internal_error`
 * with no path, stack or secret-bearing text.
 */
export function mapApiError(error) {
  if (error instanceof ApiError) return error;

  if (error instanceof SchedulerError) {
    switch (error.code) {
      case "invalid_request":
        return new ApiError(API_ERROR.INVALID_REQUEST, error.message, { cause: error });
      case "not_found":
        return new ApiError(API_ERROR.NOT_FOUND, error.message, { cause: error });
      case "conflict":
      case "interrupted":
        return new ApiError(API_ERROR.CONFLICT, error.message, { cause: error });
      case "scheduler_busy":
        return new ApiError(
          API_ERROR.BUSY,
          "scheduler is busy; retry after the active run settles",
          { cause: error },
        );
      default:
        break;
    }
  }

  if (error instanceof RunStoreError) {
    switch (error.code) {
      case "not_found":
        return new ApiError(API_ERROR.NOT_FOUND, error.message, { cause: error });
      case "invalid_run_id":
        return new ApiError(API_ERROR.INVALID_REQUEST, "invalid research run id", { cause: error });
      case "invalid_request":
        return new ApiError(API_ERROR.INVALID_REQUEST, error.message, { cause: error });
      default:
        break;
    }
  }

  if (error instanceof ConversationStoreError || error instanceof MemoryStoreError) {
    if (error.code === "not_found") {
      return new ApiError(API_ERROR.NOT_FOUND, "not found", { cause: error });
    }
    return new ApiError(API_ERROR.INVALID_REQUEST, "invalid conversation or memory request", { cause: error });
  }

  return new ApiError(API_ERROR.INTERNAL_ERROR, "internal error", { cause: error });
}

/**
 * @param {{ controller: object }} options
 */
export function createApiRouter({ controller }) {
  /**
   * @param {{ method: string, pathname: string, query?: Record<string,string>, body?: unknown, headers?: Record<string,string|string[]|undefined> }} request
   */
  async function dispatch({ method, pathname, query = {}, body, headers = {}, rawBody, contentType }) {
    let routeName = "unmatched";
    try {
      const segments = decodeSegments(pathname);
      const candidates = ROUTES.map((route) => ({ route, params: matchPattern(route.pattern, segments) })).filter(
        (entry) => entry.params !== null,
      );
      if (candidates.length === 0) throw notFound();

      const upperMethod = String(method ?? "").toUpperCase();
      const matched = candidates.find((entry) => entry.route.method === upperMethod);
      if (!matched) {
        routeName = candidates[0].route.name;
        throw new ApiError(API_ERROR.METHOD_NOT_ALLOWED, `method ${upperMethod} is not allowed for this route`, {
          headers: { allow: candidates.map((entry) => entry.route.method).join(", ") },
        });
      }

      routeName = matched.route.name;
      assertQueryAllowed(matched.route, query);
      const data = await matched.route.run(controller, {
        params: matched.params,
        query,
        body,
        headers,
        rawBody,
        contentType,
      });
      if (matched.route.stream) {
        return {
          status: matched.route.successStatus ?? 200,
          route: routeName,
          stream: data,
        };
      }
      if (matched.route.binary) {
        const record = data?.record ?? {};
        const buffer = Buffer.isBuffer(data?.data) ? data.data : Buffer.alloc(0);
        const filename = typeof record.filename === "string" && record.filename.length > 0
          ? record.filename
          : record.attachmentId ?? "attachment";
        const asciiFallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
        const encoded = encodeURIComponent(filename).replace(
          /[!'()*]/g,
          (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
        );
        return {
          status: matched.route.successStatus ?? 200,
          route: routeName,
          binary: buffer,
          headers: {
            "content-type": typeof record.mimeType === "string" && record.mimeType.length > 0
              ? record.mimeType
              : "application/octet-stream",
            "content-disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`,
            "content-length": String(buffer.length),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        };
      }
      if (matched.route.empty) {
        return {
          status: matched.route.successStatus ?? 204,
          route: routeName,
          empty: true,
          headers: { ...(matched.route.headers ?? {}) },
        };
      }
      const headersOut = { ...(matched.route.headers ?? {}) };
      if (matched.route.successStatus === 201 && data?.schedule?.scheduleId) {
        headersOut.location = `/v1/schedules/${data.schedule.scheduleId}`;
      }
      // A replayed idempotent conversation message is a `200`, not a new `202`.
      const status =
        routeName === "conversations.messages.create" && data?.reused === true
          ? 200
          : (matched.route.successStatus ?? 200);
      return {
        status,
        route: routeName,
        body: { ok: true, data },
        headers: headersOut,
      };
    } catch (error) {
      const apiError = mapApiError(error);
      if (apiError.code === API_ERROR.INTERNAL_ERROR) {
        // Diagnostic without content: the class/name is enough to correlate a
        // log line with the code path; the message may contain host paths.
        controller.logger?.warn?.(`api: internal error (${error?.name ?? "Error"})`);
      }
      return {
        status: apiError.status,
        route: routeName,
        body: {
          ok: false,
          error: { ...apiErrorRecord(apiError.code, apiError.message), ...(apiError.details ?? {}) },
        },
        headers: apiError.headers,
      };
    }
  }

  return { dispatch, routes: ROUTES };
}
