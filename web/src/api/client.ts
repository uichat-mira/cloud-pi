import { createSseParser, decodeAskEvent } from "../lib/sse";
import { classifyAttachment } from "../lib/attachments";
import { describeHttpError, describeImBindingError, describeSseError, type ErrorInfo } from "../lib/errors";
import { conversationPathId, memoryPathId, runPathId } from "../lib/ids";
import { MEMORY_PAGE_SIZE } from "../lib/memory";
import type {
  AppendMessageResult,
  AskEvent,
  AttachmentView,
  ConversationListPage,
  ConversationMessage,
  ConversationSummary,
  ImBindingsView,
  ImBindTokenView,
  ImFeishuQrView,
  ImQrBindView,
  MemoryListPage,
  AdminModelListPage,
  AdminModelResponse,
  MessageListPage,
  ModelCreateInput,
  ModelDiscoverInput,
  ModelDiscoverResult,
  ModelListPage,
  ModelUpdateInput,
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
  readonly imCode?: string;
  readonly hint?: string;
  readonly summary?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    info: ErrorInfo,
    retryAfterMs?: number,
    extras: { imCode?: string; hint?: string; summary?: string } = {},
  ) {
    super(message || info.title);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.info = info;
    this.imCode = extras.imCode;
    this.hint = extras.hint;
    this.summary = extras.summary;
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

function readErrorBody(text: string): {
  code?: string;
  message?: string;
  retryAfterMs?: number;
  imCode?: string;
  hint?: string;
  summary?: string;
} {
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
          imCode: typeof detail.imCode === "string" ? detail.imCode : undefined,
          hint: typeof detail.hint === "string" ? detail.hint : undefined,
          summary: typeof detail.summary === "string" ? detail.summary : undefined,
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

function buildHttpErrorFromParts(status: number, headers: Headers, text: string): HttpError {
  const body = readErrorBody(text);
  const retryAfterMs = parseRetryAfterMs(headers, body.retryAfterMs);
  const code = body.code ?? `http_${status}`;
  const info = body.imCode
    ? describeImBindingError(body.imCode, { hint: body.hint, summary: body.summary })
    : status === 410 || code === "EVENTS_EXPIRED"
      ? describeSseError("EVENTS_EXPIRED", { fallbackCode: code })
      : describeHttpError(status, code, { retryAfterMs });
  return new HttpError(status, code, body.message ?? "", info, retryAfterMs, {
    imCode: body.imCode,
    hint: body.hint,
    summary: body.summary,
  });
}

function buildHttpError(response: Response, text: string): HttpError {
  return buildHttpErrorFromParts(response.status, response.headers, text);
}

function readEnvelope<T>(status: number, headers: Headers, text: string): T {
  if (status === 204) return undefined as T;
  const payload: unknown = text ? JSON.parse(text) : null;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (record.ok === true && "data" in record) return record.data as T;
    if (record.ok === false) throw buildHttpErrorFromParts(status, headers, text);
  }
  return payload as T;
}

function xhrHeaders(xhr: XMLHttpRequest): Headers {
  return { get: (name: string) => xhr.getResponseHeader(name) } as unknown as Headers;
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
    return readEnvelope<T>(response.status, response.headers, text);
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

    listModels() {
      return request<ModelListPage>("GET", "/v1/models");
    },

    listAdminModels() {
      return request<AdminModelListPage>("GET", "/v1/models?includeDisabled=1");
    },

    createModel(input: ModelCreateInput) {
      return request<AdminModelResponse>("POST", "/v1/models", input);
    },

    updateModel(modelId: string, patch: ModelUpdateInput) {
      return request<AdminModelResponse>("PATCH", `/v1/models/${encodeURIComponent(modelId)}`, patch);
    },

    deleteModel(modelId: string) {
      return request<void>("DELETE", `/v1/models/${encodeURIComponent(modelId)}`);
    },

    discoverModels(input: ModelDiscoverInput) {
      return request<ModelDiscoverResult>("POST", "/v1/models/discover", input);
    },

    async logout(): Promise<{ remoteRevoked: boolean }> {
      const response = await fetchImpl(`${baseUrl}/oauth/logout`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
        headers: { accept: "application/json", "x-csrf-token": getCsrfToken() },
      });
      if (response.status === 204) return { remoteRevoked: true };
      if (response.status === 200 && (await response.json()).remoteRevoked === false) {
        return { remoteRevoked: false };
      }
      throw new Error("Logout was not confirmed");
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

    updateConversationModel(conversationId: string, modelId: string) {
      return request<ConversationSummary>(
        "PATCH",
        `/v1/conversations/${conversationPathId(conversationId)}`,
        { modelId },
      );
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

    startImFeishuQr(appId?: string | null) {
      return request<ImFeishuQrView>(
        "POST",
        "/v1/im/bindings/feishu/qr",
        appId ? { appId } : {},
      );
    },

    getImFeishuQr(registrationId: string) {
      return request<ImFeishuQrView>(
        "GET",
        `/v1/im/bindings/feishu/qr/${encodeURIComponent(registrationId)}`,
      );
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
      {
        maxOutputTokens = 4096,
        clientRequestId,
        attachmentIds,
      }: { maxOutputTokens?: number; clientRequestId?: string; attachmentIds?: string[] } = {},
    ) {
      return request<AppendMessageResult>(
        "POST",
        `/v1/conversations/${conversationPathId(conversationId)}/messages`,
        {
          content,
          maxOutputTokens,
          ...(clientRequestId ? { clientRequestId } : {}),
          ...(attachmentIds && attachmentIds.length > 0 ? { attachmentIds } : {}),
        },
      );
    },

    /**
     * Upload one attachment as multipart/form-data. XHR is used instead of
     * `fetch` because upload progress is part of the AGT-128 contract.
     */
    uploadAttachment(
      conversationId: string,
      file: File,
      {
        signal,
        onProgress,
      }: { signal?: AbortSignal; onProgress?: (loaded: number, total: number) => void } = {},
    ): Promise<AttachmentView> {
      const path = `${baseUrl}/v1/conversations/${conversationPathId(conversationId)}/attachments`;
      const classified = classifyAttachment({ name: file.name, type: file.type, size: file.size });
      if (!classified) {
        return Promise.reject(new TypeError("unsupported attachment type"));
      }
      const uploadFile =
        file.type === classified.mimeType
          ? file
          : new File([file], file.name, { type: classified.mimeType, lastModified: file.lastModified });
      const form = new FormData();
      form.append("file", uploadFile, uploadFile.name);

      return new Promise<AttachmentView>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", path);
        xhr.withCredentials = true;
        xhr.setRequestHeader("accept", "application/json");
        const token = getCsrfToken();
        if (token) xhr.setRequestHeader("x-csrf-token", token);
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) onProgress?.(event.loaded, event.total);
        };
        xhr.onload = () => {
          const text = xhr.responseText ?? "";
          try {
            if (xhr.status < 200 || xhr.status >= 300) {
              reject(buildHttpErrorFromParts(xhr.status, xhrHeaders(xhr), text));
              return;
            }
            resolve(readEnvelope<AttachmentView>(xhr.status, xhrHeaders(xhr), text));
          } catch (error) {
            reject(error instanceof HttpError ? error : new TypeError("invalid attachment response"));
          }
        };
        xhr.onerror = () => reject(new TypeError("attachment upload network error"));
        xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal) {
          if (signal.aborted) {
            xhr.abort();
            return;
          }
          signal.addEventListener("abort", () => xhr.abort(), { once: true });
        }
        xhr.send(form);
      });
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
