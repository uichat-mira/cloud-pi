import { createSseParser, decodeAskEvent } from "../lib/sse";
import { describeHttpError, describeSseError, type ErrorInfo } from "../lib/errors";
import { conversationPathId, memoryPathId, runPathId } from "../lib/ids";
import { MEMORY_PAGE_SIZE } from "../lib/memory";
import type {
  AppendMessageResult,
  AskEvent,
  ConversationListPage,
  ConversationMessage,
  ConversationSummary,
  ImBindingsView,
  ImBindTokenView,
  ImQrBindView,
  MemoryListPage,
  MessageListPage,
  RunView,
  ScheduleCreateInput,
  ScheduleListPage,
  ScheduleResponse,
  ScheduleRunNowResponse,
  SessionView,
} from "./types";

export const CSRF_COOKIE = "cloud_pi_csrf";
export const DEFAULT_PAGE_SIZE = 20;
export const DEFAULT_MESSAGE_PAGE_SIZE = 50;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs?: number;
  readonly info: ErrorInfo;

  constructor(status: number, code: string, message: string, info: ErrorInfo, retryAfterMs?: number) {
    super(message || info.title);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.info = info;
  }

  get isEventsExpired(): boolean {
    return this.status === 410 || this.code === "EVENTS_EXPIRED";
  }

  get needsLogin(): boolean {
    return this.status === 401;
  }
}

export function readCookieValue(name: string, cookieString = document.cookie): string {
  for (const part of cookieString.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) {
      return decodeURIComponent(trimmed.slice(name.length + 1));
    }
  }
  return "";
}

function parseRetryAfterMs(headers: Headers, fallback?: unknown): number | undefined {
  if (typeof fallback === "number" && Number.isFinite(fallback) && fallback >= 0) return fallback;
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

function readErrorBody(text: string): { code?: string; message?: string; retryAfterMs?: number } {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const error = record.error;
      if (error && typeof error === "object" && !Array.isArray(error)) {
        const detail = error as Record<string, unknown>;
        return {
          code: typeof detail.code === "string" ? detail.code : undefined,
          message: typeof detail.message === "string" ? detail.message : undefined,
          retryAfterMs: typeof detail.retryAfterMs === "number" ? detail.retryAfterMs : undefined,
        };
      }
      if (typeof error === "string") return { code: error, message: error };
      if (typeof record.message === "string") return { message: record.message };
    }
  } catch {
    // A non-JSON error body still maps by HTTP status.
  }
  return { message: text.slice(0, 500) };
}

function buildHttpError(response: Response, text: string): HttpError {
  const body = readErrorBody(text);
  const retryAfterMs = parseRetryAfterMs(response.headers, body.retryAfterMs);
  const code = body.code ?? `http_${response.status}`;
  const info =
    response.status === 410 || code === "EVENTS_EXPIRED"
      ? describeSseError("EVENTS_EXPIRED", { fallbackCode: code })
      : describeHttpError(response.status, code, { retryAfterMs });
  return new HttpError(response.status, code, body.message ?? "", info, retryAfterMs);
}

export async function toHttpError(response: Response): Promise<HttpError> {
  let text = "";
  try {
    text = await response.text();
  } catch {
    // Fall through to a status-only mapping.
  }
  return buildHttpError(response, text);
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  getCsrfToken?: () => string;
}

export interface StreamOptions {
  since?: number;
  signal?: AbortSignal;
  onEvent: (event: AskEvent) => void;
}

export function createApiClient(options: ApiClientOptions = {}) {
  const baseUrl = options.baseUrl ?? "";
  const fetchImpl = options.fetchImpl ?? fetch;
  const getCsrfToken =
    options.getCsrfToken ?? (() => readCookieValue(CSRF_COOKIE));

  async function request<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    const init: RequestInit = {
      method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    if (method !== "GET") {
      const token = getCsrfToken();
      if (token) headers["x-csrf-token"] = token;
    }
    const response = await fetchImpl(`${baseUrl}${path}`, init);
    const text = await response.text();
    if (!response.ok) throw buildHttpError(response, text);
    if (response.status === 204) return undefined as T;
    const payload: unknown = text ? JSON.parse(text) : null;
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const record = payload as Record<string, unknown>;
      if (record.ok === true && "data" in record) return record.data as T;
      if (record.ok === false) throw buildHttpError(response, text);
    }
    return payload as T;
  }

  return {
    async getSession(): Promise<SessionView> {
      const response = await fetchImpl(`${baseUrl}/oauth/session`, {
        headers: { accept: "application/json" },
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) throw await toHttpError(response);
      return (await response.json()) as SessionView;
    },

    listConversations({ limit = DEFAULT_PAGE_SIZE, cursor = null }: { limit?: number; cursor?: string | null } = {}) {
      const params = new URLSearchParams();
      params.set("limit", String(limit));
      if (cursor) params.set("cursor", cursor);
      return request<ConversationListPage>("GET", `/v1/conversations?${params.toString()}`);
    },

    logout() {
      return request<void>("POST", "/oauth/logout");
    },

    createConversation(title?: string) {
      const body = title === undefined ? {} : { title };
      return request<ConversationSummary>("POST", "/v1/conversations", body);
    },

    getConversation(conversationId: string) {
      return request<ConversationSummary>("GET", `/v1/conversations/${conversationPathId(conversationId)}`);
    },

    renameConversation(conversationId: string, title: string) {
      return request<ConversationSummary>("PATCH", `/v1/conversations/${conversationPathId(conversationId)}`, { title });
    },

    deleteConversation(conversationId: string, { cascadeMemory = false }: { cascadeMemory?: boolean } = {}) {
      const suffix = cascadeMemory ? "?cascade=memory" : "";
      return request<void>("DELETE", `/v1/conversations/${conversationPathId(conversationId)}${suffix}`);
    },

    listMemory({ limit = MEMORY_PAGE_SIZE }: { limit?: number } = {}) {
      const params = new URLSearchParams();
      params.set("limit", String(limit));
      return request<MemoryListPage>("GET", `/v1/memory?${params.toString()}`);
    },

    listImBindings() {
      return request<ImBindingsView>("GET", "/v1/im/bindings");
    },

    createImBindToken(platform = "feishu") {
      return request<ImBindTokenView>("POST", "/v1/im/bindings/token", { platform });
    },

    startImQrBind(platform: string) {
      return request<ImQrBindView>("POST", "/v1/im/bindings/qr", { platform });
    },

    pollImQrBind(platform: string, taskId: string) {
      return request<ImQrBindView>("POST", "/v1/im/bindings/qr/poll", { platform, taskId });
    },

    deleteImBinding(platform: string) {
      return request<void>("DELETE", `/v1/im/bindings/${encodeURIComponent(platform)}`);
    },

    deleteMemory(memoryId: string) {
      return request<void>("DELETE", `/v1/memory/${memoryPathId(memoryId)}`);
    },

    listSchedules() {
      return request<ScheduleListPage>("GET", "/v1/schedules");
    },

    createSchedule(input: ScheduleCreateInput) {
      return request<ScheduleResponse>("POST", "/v1/schedules", input);
    },

    updateSchedule(scheduleId: string, patch: Partial<ScheduleCreateInput>) {
      return request<ScheduleResponse>(
        "PATCH",
        `/v1/schedules/${encodeURIComponent(scheduleId)}`,
        patch,
      );
    },

    deleteSchedule(scheduleId: string) {
      return request<void>("DELETE", `/v1/schedules/${encodeURIComponent(scheduleId)}`);
    },

    pauseSchedule(scheduleId: string) {
      return request<ScheduleResponse>(
        "POST",
        `/v1/schedules/${encodeURIComponent(scheduleId)}/pause`,
      );
    },

    enableSchedule(scheduleId: string) {
      return request<ScheduleResponse>(
        "POST",
        `/v1/schedules/${encodeURIComponent(scheduleId)}/enable`,
      );
    },

    runScheduleNow(scheduleId: string) {
      return request<ScheduleRunNowResponse>(
        "POST",
        `/v1/schedules/${encodeURIComponent(scheduleId)}/run-now`,
      );
    },

    listMessages(
      conversationId: string,
      { limit = DEFAULT_MESSAGE_PAGE_SIZE, before = null }: { limit?: number; before?: number | null } = {},
    ) {
      const params = new URLSearchParams();
      params.set("limit", String(limit));
      if (before !== null) params.set("before", String(before));
      return request<MessageListPage>(
        "GET",
        `/v1/conversations/${conversationPathId(conversationId)}/messages?${params.toString()}`,
      );
    },

    appendMessage(
      conversationId: string,
      content: string,
      { maxOutputTokens = 4096, clientRequestId }: { maxOutputTokens?: number; clientRequestId?: string } = {},
    ) {
      return request<AppendMessageResult>(
        "POST",
        `/v1/conversations/${conversationPathId(conversationId)}/messages`,
        {
          content,
          maxOutputTokens,
          ...(clientRequestId ? { clientRequestId } : {}),
        },
      );
    },

    getRun(runId: string) {
      return request<RunView>("GET", `/v1/ask/${runPathId(runId)}`);
    },

    cancelRun(runId: string) {
      return request<unknown>("POST", `/v1/ask/${runPathId(runId)}/cancel`);
    },

    async streamEvents(runId: string, { since = 0, signal, onEvent }: StreamOptions): Promise<void> {
      const headers: Record<string, string> = {
        accept: "text/event-stream",
        "cache-control": "no-cache",
      };
      if (since > 0) headers["last-event-id"] = String(since);
      const response = await fetchImpl(`${baseUrl}/v1/ask/${runPathId(runId)}/events`, {
        method: "GET",
        headers,
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      if (!response.ok) throw await toHttpError(response);
      if (!response.body) throw new Error("stream response has no body");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser();
      const deliver = (frames: ReturnType<typeof parser.push>) => {
        for (const frame of frames) {
          const event = decodeAskEvent(frame);
          if (event) onEvent(event);
        }
      };

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          deliver(parser.push(decoder.decode(value, { stream: true })));
        }
        deliver(parser.push(decoder.decode()));
        deliver(parser.flush());
      } finally {
        reader.releaseLock();
      }
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

export function upsertMessage(
  messages: readonly ConversationMessage[],
  message: ConversationMessage,
): ConversationMessage[] {
  const index = messages.findIndex((entry) => entry.messageId === message.messageId);
  if (index === -1) return [...messages, message];
  const next = [...messages];
  next[index] = message;
  return next;
}
