import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { QRCodeSVG } from "qrcode.react";
import { createApiClient, HttpError } from "./api/client";
import type {
  AdminModelInfo,
  AskEventMeta,
  AttachmentKind,
  ConversationMessage,
  ConversationSummary,
  ImBindingsView,
  ImBindTokenView,
  ImFeishuQrView,
  ImQrBindView,
  MemoryEntry,
  MessageAttachmentView,
  ModelCreateInput,
  ModelDiscoverResult,
  ModelListPage,
  ToolStepView,
  TurnPhase,
} from "./api/types";
import { MarkdownContent } from "./components/Markdown";
import { Schedules } from "./components/Schedules";
import {
  IconArrowLeft,
  IconArrowUp,
  IconChat,
  IconChevronRight,
  IconDownload,
  IconLink,
  IconLogout,
  IconMe,
  IconMemory,
  IconRefresh,
  IconSparkles,
  IconTasks,
} from "./components/Icons";
import { backoffDelay, sleep } from "./lib/backoff";
import {
  ATTACHMENT_THUMB_FAILURE_LABEL,
  attachmentAccept,
  formatFileSize,
  truncationNotice,
  validateAttachment,
} from "./lib/attachments";
import {
  mergeConversationPage,
  mergeOlderMessages,
  removeConversation,
  sortConversations,
  terminalMessages,
  upsertConversation,
} from "./lib/conversations";
import {
  describeImBindingError,
  describeMemoryDeleteFailure,
  describeNetworkError,
  describeSseError,
  type ErrorInfo,
} from "./lib/errors";
import { createClientRequestId } from "./lib/ids";
import {
  MEMORY_PAGE_SIZE,
  nextMemoryLimit,
  removeMemory,
  sortMemories,
} from "./lib/memory";
import { autofillModelId, modelDiscoveryNotice } from "./lib/model-discovery";
import { currentModel, modelLabel, modelSupportsVision } from "./lib/models";
import { createTurnAssembler, type TurnAssembler } from "./lib/sse";
import {
  detectWebClipPlatform,
  WEB_CLIP_DOWNLOAD_HREF,
  WEB_CLIP_FILE,
} from "./lib/webclip";
import "./styles.css";

type SessionState = "checking" | "ready" | "anonymous" | "offline";
type AppView = "chat" | "memory" | "im" | "schedules" | "me";

const QR_STATUS_TEXT: Record<ImQrBindView["status"], string> = {
  pending: "等待扫码",
  scanned: "已扫码，请在手机确认",
  success: "绑定成功",
  expired: "二维码已过期，请重新生成",
  failed: "绑定失败，请重新生成",
};

const FEISHU_QR_STATUS_TEXT: Record<ImFeishuQrView["status"], string> = {
  pending: "正在创建飞书应用二维码…",
  qr_ready: "等待扫码",
  polling: "已扫码，请在飞书确认",
  success: "飞书应用已创建并绑定",
  expired: "二维码已过期，请重新生成",
  failed: "飞书扫码注册失败，请重新生成",
};

interface ActiveTurnView {
  runId: string;
  userText: string;
  text: string;
  phase: TurnPhase | "reconnecting" | "cancelling";
  error: ErrorInfo | null;
  meta: AskEventMeta | null;
  tools: ToolStepView[];
  attachments: DisplayAttachment[];
  lastSeq: number;
}

interface ActiveTurn {
  runId: string;
  conversationId: string;
  userText: string;
  attachments: DisplayAttachment[];
  assembler: TurnAssembler;
  controller: AbortController;
}

interface DisplayAttachment {
  kind: AttachmentKind;
  filename: string;
  size: number;
  previewUrl: string | null;
}

interface PendingAttachment extends DisplayAttachment {
  localId: string;
  file: File;
  status: "uploading" | "ready" | "error";
  progress: number;
  attachmentId: string | null;
  error: ErrorInfo | null;
}

interface ModelFormState {
  id: string;
  name: string;
  provider: string;
  modelId: string;
  baseUrl: string;
  apiKey: string;
  contextWindow: string;
  maxOutputTokens: string;
  supportsVision: boolean;
  enabled: boolean;
  isDefault: boolean;
}

function emptyModelForm(): ModelFormState {
  return {
    id: "",
    name: "",
    provider: "",
    modelId: "",
    baseUrl: "",
    apiKey: "",
    contextWindow: "",
    maxOutputTokens: "",
    supportsVision: false,
    enabled: true,
    isDefault: false,
  };
}

function revokePreview(url: string | null): void {
  if (url) URL.revokeObjectURL(url);
}

let localAttachmentSeq = 0;

function createLocalAttachmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  localAttachmentSeq += 1;
  return `local-${Date.now()}-${localAttachmentSeq}`;
}

function AttachmentThumb({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span
        className="attachment-thumb-failed"
        role="img"
        aria-label={`${alt}：${ATTACHMENT_THUMB_FAILURE_LABEL}`}
        title={ATTACHMENT_THUMB_FAILURE_LABEL}
      >
        {ATTACHMENT_THUMB_FAILURE_LABEL}
      </span>
    );
  }
  return <img className="attachment-thumb" src={src} alt={alt} onError={() => setFailed(true)} />;
}

function AttachmentChips({ attachments }: { attachments: DisplayAttachment[] }) {
  if (attachments.length === 0) return null;
  return (
    <ul className="attachment-chips" aria-label="消息附件">
      {attachments.map((attachment, index) => (
        <li key={`${attachment.filename}-${index}`} className="attachment-chip">
          {attachment.kind === "image" && attachment.previewUrl ? (
            <a
              className="attachment-thumb-link"
              href={attachment.previewUrl}
              target="_blank"
              rel="noreferrer"
              title="查看图片"
            >
              <AttachmentThumb src={attachment.previewUrl} alt={attachment.filename} />
            </a>
          ) : (
            <span
              className="attachment-file-icon"
              aria-hidden="true"
              title={
                attachment.kind === "office"
                  ? "办公文档内容解析后发送给模型"
                  : "文本内容仅发送给模型，不在本地保留"
              }
            >
              文件
            </span>
          )}
          <span className="attachment-name" title={attachment.filename}>
            {attachment.filename}
          </span>
          <span className="muted small">{formatFileSize(attachment.size)}</span>
        </li>
      ))}
    </ul>
  );
}

function MessageFiles({ attachments }: { attachments: MessageAttachmentView[] }) {
  if (attachments.length === 0) return null;
  return (
    <ul className="attachment-chips message-files" aria-label="可下载文件">
      {attachments.map((attachment, index) => {
        const filename = attachment.filename ?? attachment.attachmentId;
        return (
          <li key={`${attachment.attachmentId}-${index}`} className="attachment-chip">
            <a
              className="attachment-download"
              href={attachment.downloadUrl}
              download={filename}
              title={`下载 ${filename}`}
            >
              <span className="attachment-file-icon" aria-hidden="true">
                下载
              </span>
              <span className="attachment-name">{filename}</span>
              <span className="muted small">{formatFileSize(attachment.size)}</span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}

function errorInfo(error: unknown): ErrorInfo {
  if (error instanceof HttpError) return error.info;
  return describeNetworkError();
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function phaseLabel(phase: ActiveTurnView["phase"]): string {
  if (phase === "reconnecting") return "连接中断，正在重连…";
  if (phase === "cancelling") return "正在取消…";
  if (phase === "streaming") return "正在生成…";
  if (phase === "cancelled") return "已取消";
  if (phase === "error") return "生成失败";
  return "已完成";
}

function turnMetaText(meta: AskEventMeta): string {
  const parts: string[] = [];
  if (meta.turnIndex) parts.push(`第 ${meta.turnIndex} 轮`);
  if (typeof meta.contextTurns === "number") parts.push(`参考 ${meta.contextTurns} 轮上下文`);
  if (meta.trimmed) parts.push("已裁剪过长历史");
  if (meta.memoryIdsUsed?.length) parts.push(`使用 ${meta.memoryIdsUsed.length} 条记忆`);
  return parts.join(" · ");
}

function greetingForNow(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "早上好";
  if (hour < 18) return "下午好";
  return "晚上好";
}

function PiBadge({
  size = "md",
  online = false,
}: {
  size?: "sm" | "md" | "lg" | "xl";
  online?: boolean;
}) {
  return (
    <span className={`pi-badge pi-badge-${size}`} aria-hidden="true">
      π
      {online ? <span className="pi-online-dot" /> : null}
    </span>
  );
}

const TOOL_START_LABELS: Record<string, string> = {
  research_web_search: "正在搜索…",
  research_read_page: "正在打开页面…",
  memory_write: "正在记录记忆…",
  office_read_document: "正在读取文档…",
  office_create_docx: "正在生成 Word 文档…",
  office_create_xlsx: "正在生成 Excel 表格…",
  office_create_pptx: "正在生成 PowerPoint…",
  office_create_pdf: "正在生成 PDF…",
  office_merge_pdf: "正在合并 PDF…",
  office_split_pdf: "正在拆分 PDF…",
  office_fill_pdf_form: "正在填写 PDF 表单…",
  office_edit_docx: "正在修改 Word 文档…",
  office_edit_xlsx: "正在修改 Excel 表格…",
  office_edit_pptx: "正在修改 PowerPoint…",
};

const TOOL_NAME_LABELS: Record<string, string> = {
  research_web_search: "搜索网页",
  research_read_page: "打开页面",
  memory_write: "记录记忆",
  office_read_document: "读取文档",
  office_create_docx: "生成 Word 文档",
  office_create_xlsx: "生成 Excel 表格",
  office_create_pptx: "生成 PowerPoint",
  office_create_pdf: "生成 PDF",
  office_merge_pdf: "合并 PDF",
  office_split_pdf: "拆分 PDF",
  office_fill_pdf_form: "填写 PDF 表单",
  office_edit_docx: "修改 Word 文档",
  office_edit_xlsx: "修改 Excel 表格",
  office_edit_pptx: "修改 PowerPoint",
};

function toolStepLabel(step: ToolStepView): string {
  if (step.cancelled) return step.summary ?? "已取消";
  if (step.summary) return step.summary;
  if (step.phase === "started") return TOOL_START_LABELS[step.name] ?? `正在使用 ${step.name}…`;
  if (step.ok === false) return `${TOOL_NAME_LABELS[step.name] ?? step.name}失败`;
  return TOOL_NAME_LABELS[step.name] ?? step.name;
}

function ToolSteps({ steps }: { steps: ToolStepView[] }) {
  if (steps.length === 0) return null;
  return (
    <ul className="tool-steps" aria-label="检索步骤">
      {steps.map((step) => (
        <li
          key={step.key}
          className={`tool-step tool-step-${step.phase}${step.cancelled ? " tool-step-cancelled" : ""}`}
        >
          <span className="tool-step-marker" aria-hidden="true">
            {step.phase === "started" ? "…" : step.cancelled || step.ok === false ? "!" : "✓"}
          </span>
          <span className="tool-step-label">{toolStepLabel(step)}</span>
          {typeof step.durationMs === "number" && step.durationMs > 0 ? (
            <span className="tool-step-duration">{(step.durationMs / 1_000).toFixed(1)}s</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function relativeTime(iso: string): string {
  const value = Date.parse(iso);
  if (!Number.isFinite(value)) return iso;
  const deltaSeconds = Math.round((value - Date.now()) / 1_000);
  const formatter = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
  if (Math.abs(deltaSeconds) < 60) return formatter.format(deltaSeconds, "second");
  const deltaMinutes = Math.round(deltaSeconds / 60);
  if (Math.abs(deltaMinutes) < 60) return formatter.format(deltaMinutes, "minute");
  const deltaHours = Math.round(deltaMinutes / 60);
  if (Math.abs(deltaHours) < 24) return formatter.format(deltaHours, "hour");
  return formatter.format(Math.round(deltaHours / 24), "day");
}

function Countdown({ expiresAt, active }: { expiresAt: string; active: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  const remaining = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= 0) return <span>已过期</span>;
  const total = Math.floor(remaining / 1_000);
  const minutes = String(Math.floor(total / 60)).padStart(2, "0");
  const seconds = String(total % 60).padStart(2, "0");
  return (
    <span>
      剩余 {minutes}:{seconds}
    </span>
  );
}

function qrFailureText(error?: string, summary?: string): string {
  const known: Record<string, string> = {
    identity_already_bound: "该 IM 账号已绑定其他 Mira 账号，请先在原账号解绑。",
    missing_user_openid: "平台没有返回用户标识，请重新扫码。",
    missing_identity: "平台没有返回用户标识，请重新扫码。",
    channel_start_failed: "机器人通道启动失败，请重新扫码。",
    qr_failed: "平台未能完成扫码，请重新生成二维码。",
    invalid_credentials: "平台返回的凭证不完整，请重新扫码。",
    invalid_response: "扫码服务返回了无法识别的结果，请重试。",
    sidecar_unreachable: "扫码服务当前无法连接。",
    sidecar_rejected: "扫码服务拒绝了请求。",
    not_configured: "服务端未启用扫码绑定能力。",
    unreachable: "扫码服务当前无法连接。",
    upstream_rejected: "IM 平台拒绝了扫码请求。",
  };
  const base = known[error ?? ""] ?? "扫码绑定失败，请重新生成二维码。";
  return summary ? `${base}（平台返回：${summary}）` : base;
}

function ErrorNotice({ info, onRetry }: { info: ErrorInfo; onRetry?: () => void }) {
  return (
    <div className={`notice notice-${info.kind}`} role="alert">
      <strong>{info.title}</strong>
      <span>{info.detail}</span>
      {info.action ? <span>{info.action}</span> : null}
      {onRetry && info.retryable ? (
        <button type="button" className="link-button" onClick={onRetry}>
          重试
        </button>
      ) : null}
    </div>
  );
}

function WebClipButton() {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const isIOS = detectWebClipPlatform(userAgent) === "ios";
  return (
    <a
      className="button secondary small"
      href={WEB_CLIP_DOWNLOAD_HREF}
      download={WEB_CLIP_FILE}
      title={
        isIOS
          ? "下载 iOS 描述文件（.mobileconfig）"
          : "仅 iOS 可安装 Web Clip；其他平台请直接收藏本页"
      }
    >
      iOS 描述文件下载
    </a>
  );
}

function WebClipLinkRow() {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const isIOS = detectWebClipPlatform(userAgent) === "ios";
  return (
    <a
      className="me-row"
      href={WEB_CLIP_DOWNLOAD_HREF}
      download={WEB_CLIP_FILE}
      title={
        isIOS
          ? "下载 iOS 描述文件（.mobileconfig）"
          : "仅 iOS 可安装 Web Clip；其他平台请直接收藏本页"
      }
    >
      <span className="me-row-icon" aria-hidden="true">
        <IconDownload />
      </span>
      <span className="me-row-body">
        <span>iOS 描述文件</span>
        <span className="me-row-sub">安装到 iPhone，自动创建主屏图标</span>
      </span>
      <span className="me-row-chevron" aria-hidden="true">
        <IconChevronRight />
      </span>
    </a>
  );
}

export default function App() {
  const api = useMemo(() => createApiClient(), []);

  const [session, setSession] = useState<SessionState>("checking");
  const [subject, setSubject] = useState("");
  const [sessionHint, setSessionHint] = useState("");

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<ErrorInfo | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [conversation, setConversation] = useState<ConversationSummary | null>(null);
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [messageCursor, setMessageCursor] = useState<number | null>(null);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState<ErrorInfo | null>(null);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [activeTurn, setActiveTurn] = useState<ActiveTurnView | null>(null);
  const [lastTurnTools, setLastTurnTools] = useState<{ runId: string; tools: ToolStepView[] } | null>(null);
  const [actionError, setActionError] = useState<ErrorInfo | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [turnMetas, setTurnMetas] = useState<Record<string, AskEventMeta>>({});

  const [modelsPage, setModelsPage] = useState<ModelListPage | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<ErrorInfo | null>(null);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);

  const [modelManagerOpen, setModelManagerOpen] = useState(false);
  const [adminModels, setAdminModels] = useState<AdminModelInfo[]>([]);
  const [adminModelsLoading, setAdminModelsLoading] = useState(false);
  const [adminModelsError, setAdminModelsError] = useState<ErrorInfo | null>(null);
  const [adminModelNotice, setAdminModelNotice] = useState<string | null>(null);
  const [modelForm, setModelForm] = useState<ModelFormState>(emptyModelForm);
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [modelSaving, setModelSaving] = useState(false);
  const [modelDiscoverResult, setModelDiscoverResult] = useState<ModelDiscoverResult | null>(null);
  const [modelDiscoverLoading, setModelDiscoverLoading] = useState(false);
  const [modelDiscoverError, setModelDiscoverError] = useState<string | null>(null);

  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentHistory, setAttachmentHistory] = useState<Record<string, DisplayAttachment[]>>({});

  const [view, setView] = useState<AppView>(() =>
    typeof window !== "undefined" && window.location.pathname.replace(/\/+$/, "") === "/im" ? "im" : "chat",
  );
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [memoryTotal, setMemoryTotal] = useState(0);
  const [memoryLimit, setMemoryLimit] = useState(MEMORY_PAGE_SIZE);
  const [memoryLoaded, setMemoryLoaded] = useState(false);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<ErrorInfo | null>(null);
  const [memoryNotice, setMemoryNotice] = useState<string | null>(null);
  const [deletingMemoryId, setDeletingMemoryId] = useState<string | null>(null);

  const [imBindings, setImBindings] = useState<ImBindingsView | null>(null);
  const [imToken, setImToken] = useState<ImBindTokenView | null>(null);
  const [imQr, setImQr] = useState<Partial<Record<"qq" | "wechat", ImQrBindView>>>({});
  const [imFeishuQr, setImFeishuQr] = useState<ImFeishuQrView | null>(null);
  const [imLoading, setImLoading] = useState(false);
  const [imBusy, setImBusy] = useState(false);
  const [imError, setImError] = useState<ErrorInfo | null>(null);
  const [imNotice, setImNotice] = useState<string | null>(null);

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteCascadeMemory, setDeleteCascadeMemory] = useState(false);

  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");

  const activeRef = useRef<ActiveTurn | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const modelPickerRef = useRef<HTMLDivElement | null>(null);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const modelDiscoverSeqRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const documentInputRef = useRef<HTMLInputElement | null>(null);
  const pendingRef = useRef<PendingAttachment[]>([]);
  const attachmentHistoryRef = useRef<Record<string, DisplayAttachment[]>>({});
  const uploadControllersRef = useRef(new Map<string, AbortController>());

  useEffect(() => {
    pendingRef.current = pendingAttachments;
  }, [pendingAttachments]);

  useEffect(() => {
    attachmentHistoryRef.current = attachmentHistory;
  }, [attachmentHistory]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current);
      for (const controller of uploadControllersRef.current.values()) controller.abort();
      uploadControllersRef.current.clear();
      for (const attachment of pendingRef.current) revokePreview(attachment.previewUrl);
      for (const attachments of Object.values(attachmentHistoryRef.current)) {
        for (const attachment of attachments) revokePreview(attachment.previewUrl);
      }
      for (const attachment of activeRef.current?.attachments ?? []) revokePreview(attachment.previewUrl);
      activeRef.current?.controller.abort();
      activeRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (renaming) renameInputRef.current?.focus();
  }, [renaming]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    function handlePointerDown(event: PointerEvent) {
      if (modelPickerRef.current && !modelPickerRef.current.contains(event.target as Node)) {
        setModelMenuOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setModelMenuOpen(false);
        modelTriggerRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [modelMenuOpen]);

  function activeView(turn: ActiveTurn, override?: Partial<ActiveTurnView>): ActiveTurnView {
    const snapshot = turn.assembler.snapshot();
    return {
      runId: turn.runId,
      userText: turn.userText,
      text: snapshot.text,
      phase: snapshot.phase,
      error: null,
      meta: snapshot.meta,
      tools: snapshot.tools,
      attachments: turn.attachments,
      lastSeq: snapshot.lastSeq,
      ...override,
    };
  }

  function flushActiveTurn() {
    const turn = activeRef.current;
    if (!turn || !mountedRef.current) return;
    setActiveTurn(activeView(turn));
  }

  function scheduleFlush(turn: ActiveTurn) {
    if (turn !== activeRef.current || flushTimerRef.current !== null) return;
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null;
      flushActiveTurn();
    }, 40);
  }

  function cancelFlush() {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }

  function stopActiveTurn() {
    const turn = activeRef.current;
    activeRef.current = null;
    turn?.controller.abort();
    cancelFlush();
    setActiveTurn(null);
  }

  async function handleAuthLoss() {
    setSession("anonymous");
    setSessionHint("登录状态已失效，请重新使用 Mira ID 登录。");
    stopActiveTurn();
  }

  async function loadFirstPage() {
    setListLoading(true);
    setListError(null);
    try {
      const page = await api.listConversations();
      if (!mountedRef.current) return;
      setConversations(sortConversations(page.conversations));
      setNextCursor(page.nextCursor);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setListError(errorInfo(error));
    } finally {
      if (mountedRef.current) setListLoading(false);
    }
  }

  async function loadModels() {
    setModelsLoading(true);
    setModelsError(null);
    try {
      const page = await api.listModels();
      if (!mountedRef.current) return;
      setModelsPage(page);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setModelsError(errorInfo(error));
    } finally {
      if (mountedRef.current) setModelsLoading(false);
    }
  }


  async function loadAdminModels() {
    setAdminModelsLoading(true);
    setAdminModelsError(null);
    try {
      const page = await api.listAdminModels();
      if (!mountedRef.current) return;
      setAdminModels(page.models);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setAdminModelsError(errorInfo(error));
    } finally {
      if (mountedRef.current) setAdminModelsLoading(false);
    }
  }

  function resetModelDiscovery() {
    modelDiscoverSeqRef.current += 1;
    setModelDiscoverResult(null);
    setModelDiscoverError(null);
    setModelDiscoverLoading(false);
  }

  async function fetchModelList() {
    if (modelDiscoverLoading) return;
    const seq = modelDiscoverSeqRef.current + 1;
    modelDiscoverSeqRef.current = seq;
    setModelDiscoverLoading(true);
    setModelDiscoverResult(null);
    setModelDiscoverError(null);
    try {
      const result = await api.discoverModels({
        baseUrl: modelForm.baseUrl.trim(),
        apiKey: modelForm.apiKey.trim(),
        ...(editingModelId ? { id: editingModelId } : {}),
      });
      if (!mountedRef.current || seq !== modelDiscoverSeqRef.current) return;
      setModelDiscoverResult(result);
    } catch (error) {
      if (!mountedRef.current || seq !== modelDiscoverSeqRef.current) return;
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      setModelDiscoverError(
        error instanceof HttpError ? error.message || error.info.detail : describeNetworkError().detail,
      );
    } finally {
      if (mountedRef.current && seq === modelDiscoverSeqRef.current) setModelDiscoverLoading(false);
    }
  }

  function openModelManager() {
    setModelMenuOpen(false);
    setModelManagerOpen(true);
    setEditingModelId(null);
    setModelForm(emptyModelForm());
    setAdminModelNotice(null);
    resetModelDiscovery();
    void loadAdminModels();
  }

  function beginEditModel(model: AdminModelInfo) {
    setEditingModelId(model.id);
    setAdminModelNotice(null);
    resetModelDiscovery();
    setModelForm({
      id: model.id,
      name: model.name,
      provider: model.provider,
      modelId: model.modelId,
      baseUrl: "",
      apiKey: "",
      contextWindow: String(model.contextWindow),
      maxOutputTokens: String(model.maxOutputTokens),
      supportsVision: model.supportsVision,
      enabled: model.enabled,
      isDefault: model.isDefault,
    });
  }

  function optionalInteger(raw: string): number | undefined {
    const value = raw.trim();
    if (!value) return undefined;
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : Number.NaN;
  }

  async function submitModelForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (modelSaving) return;
    setAdminModelsError(null);
    setAdminModelNotice(null);
    const contextWindow = optionalInteger(modelForm.contextWindow);
    const maxOutputTokens = optionalInteger(modelForm.maxOutputTokens);
    if (Number.isNaN(contextWindow) || Number.isNaN(maxOutputTokens)) {
      setAdminModelsError({
        code: "invalid_request",
        kind: "invalid",
        title: "参数格式不正确",
        detail: "上下文与输出上限必须是整数。",
        action: null,
        retryable: false,
      });
      return;
    }
    setModelSaving(true);
    try {
      if (editingModelId) {
        await api.updateModel(editingModelId, {
          name: modelForm.name.trim() || undefined,
          provider: modelForm.provider.trim() || undefined,
          modelId: modelForm.modelId.trim() || undefined,
          baseUrl: modelForm.baseUrl.trim() || undefined,
          apiKey: modelForm.apiKey.trim() || undefined,
          contextWindow,
          maxOutputTokens,
          supportsVision: modelForm.supportsVision,
          enabled: modelForm.enabled,
          ...(modelForm.isDefault ? { default: true } : {}),
        });
        setAdminModelNotice("模型已更新，后续对话立即生效。");
      } else {
        if (!modelForm.id.trim() || !modelForm.baseUrl.trim() || !modelForm.apiKey.trim()) {
          setAdminModelsError({
            code: "invalid_request",
            kind: "invalid",
            title: "缺少必填项",
            detail: "新增模型需要 id、baseUrl 与密钥。",
            action: null,
            retryable: false,
          });
          return;
        }
        const input: ModelCreateInput = {
          id: modelForm.id.trim(),
          name: modelForm.name.trim() || undefined,
          provider: modelForm.provider.trim() || undefined,
          modelId: modelForm.modelId.trim() || undefined,
          baseUrl: modelForm.baseUrl.trim(),
          apiKey: modelForm.apiKey.trim(),
          contextWindow,
          maxOutputTokens,
          supportsVision: modelForm.supportsVision,
          enabled: modelForm.enabled,
          ...(modelForm.isDefault ? { default: true } : {}),
        };
        await api.createModel(input);
        setAdminModelNotice("模型已新增，可直接在建会话时选中。");
      }
      setEditingModelId(null);
      setModelForm(emptyModelForm());
      resetModelDiscovery();
      await loadAdminModels();
      await loadModels();
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setAdminModelsError(errorInfo(error));
    } finally {
      if (mountedRef.current) setModelSaving(false);
    }
  }

  async function toggleModel(model: AdminModelInfo) {
    setAdminModelsError(null);
    setAdminModelNotice(null);
    try {
      await api.updateModel(model.id, { enabled: !model.enabled });
      setAdminModelNotice(model.enabled ? "模型已停用，新会话不可再选择。" : "模型已启用。");
      await loadAdminModels();
      await loadModels();
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setAdminModelsError(errorInfo(error));
    }
  }

  async function setDefaultModel(model: AdminModelInfo) {
    setAdminModelsError(null);
    setAdminModelNotice(null);
    try {
      await api.updateModel(model.id, { default: true });
      setAdminModelNotice(`默认模型已切换为 ${model.name || model.id}。`);
      await loadAdminModels();
      await loadModels();
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setAdminModelsError(errorInfo(error));
    }
  }

  async function removeModel(model: AdminModelInfo) {
    if (!window.confirm(`确认删除模型「${model.name || model.id}」？`)) return;
    setAdminModelsError(null);
    setAdminModelNotice(null);
    try {
      await api.deleteModel(model.id);
      setAdminModelNotice("模型已删除。");
      if (editingModelId === model.id) {
        setEditingModelId(null);
        setModelForm(emptyModelForm());
        resetModelDiscovery();
      }
      await loadAdminModels();
      await loadModels();
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setAdminModelsError(errorInfo(error));
    }
  }

  async function bootstrap() {
    setSession("checking");
    setSessionHint("");
    try {
      const view = await api.getSession();
      if (!mountedRef.current) return;
      setSubject(view.subject);
      setSession("ready");
      void loadModels();
      await loadFirstPage();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof HttpError && error.needsLogin) {
        setSession("anonymous");
        return;
      }
      setSession("offline");
    }
  }

  useEffect(() => {
    void bootstrap();
    // The bootstrap has no reactive inputs; API/setters are stable for this page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (session !== "ready" || view !== "im") return undefined;
    void loadImBindings();
    const timer = window.setInterval(() => {
      if (!imBusy) void loadImBindings();
    }, 5_000);
    return () => window.clearInterval(timer);
    // Polling deliberately depends only on the view and session; loadImBindings
    // reads the current account through the API client.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, view]);

  useEffect(() => {
    if (session !== "ready" || view !== "im") return undefined;
    const active = (["qq", "wechat"] as const)
      .map((platform) => imQr[platform])
      .filter((item): item is ImQrBindView => Boolean(item) && (item?.status === "pending" || item?.status === "scanned"));
    if (active.length === 0) return undefined;
    const timer = window.setInterval(() => {
      for (const item of active) {
        void pollImQr(item.platform === "wechat" ? "wechat" : "qq");
      }
    }, 2_000);
    return () => window.clearInterval(timer);
    // Polling depends on the current QR tasks; the API client is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, view, imQr]);

  useEffect(() => {
    if (session !== "ready" || view !== "im") return undefined;
    if (
      !imFeishuQr ||
      (imFeishuQr.status !== "pending" && imFeishuQr.status !== "qr_ready" && imFeishuQr.status !== "polling")
    ) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      void pollFeishuQr();
    }, Math.max(2_000, imFeishuQr.pollIntervalMs ?? 0));
    return () => window.clearInterval(timer);
    // Polling depends on the current registration; the API client is stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, view, imFeishuQr]);

  async function loadMoreConversations() {
    if (!nextCursor || listLoading) return;
    setListLoading(true);
    setListError(null);
    try {
      const page = await api.listConversations({ cursor: nextCursor });
      if (!mountedRef.current) return;
      setConversations((current) => mergeConversationPage(current, page.conversations));
      setNextCursor(page.nextCursor);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setListError(errorInfo(error));
    } finally {
      if (mountedRef.current) setListLoading(false);
    }
  }

  async function loadMemories({ limit = memoryLimit }: { limit?: number } = {}) {
    setMemoryLoading(true);
    setMemoryError(null);
    try {
      const page = await api.listMemory({ limit });
      if (!mountedRef.current) return;
      setMemories(sortMemories(page.memory));
      setMemoryTotal(page.total);
      setMemoryLimit(limit);
      setMemoryLoaded(true);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setMemoryError(errorInfo(error));
    } finally {
      if (mountedRef.current) setMemoryLoading(false);
    }
  }

  async function loadImBindings() {
    setImLoading(true);
    setImError(null);
    try {
      const page = await api.listImBindings();
      if (!mountedRef.current) return;
      setImBindings(page);
      setImToken((current) => {
        const bound = page.platforms.some((item) => item.status === "bound");
        return bound ? null : current;
      });
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setImError(errorInfo(error));
    } finally {
      if (mountedRef.current) setImLoading(false);
    }
  }

  function openImView() {
    setView("im");
    setDeleteConfirmOpen(false);
    setImNotice(null);
    void loadImBindings();
  }

  function openMeView() {
    setView("me");
    setDeleteConfirmOpen(false);
  }

  function refreshCurrentView() {
    if (view === "chat") void loadFirstPage();
    else if (view === "memory") void loadMemories({ limit: memoryLimit });
    else if (view === "im") void loadImBindings();
  }

  function goBackToList() {
    stopActiveTurn();
    releasePendingAttachments();
    clearAttachmentHistory();
    setModelManagerOpen(false);
    resetModelDiscovery();
    setDeleteConfirmOpen(false);
    setRenaming(false);
    setActionError(null);
    setNotice(null);
    setSelectedId(null);
    setConversation(null);
    setMessages([]);
    setMessageCursor(null);
    setMessagesError(null);
    setMessagesLoading(false);
  }

  async function startConversationFromHome(prefill?: string) {
    if (prefill !== undefined) setDraft(prefill);
    await createConversation();
  }

  async function generateImBindToken() {
    if (imBusy) return;
    setImBusy(true);
    setImError(null);
    setImNotice(null);
    try {
      const token = await api.createImBindToken("feishu");
      if (!mountedRef.current) return;
      setImToken(token);
      setImNotice("绑定码已生成，请在飞书私聊中发送下面的命令。");
      await loadImBindings();
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setImError(errorInfo(error));
    } finally {
      if (mountedRef.current) setImBusy(false);
    }
  }

  async function startFeishuQr() {
    if (imBusy) return;
    setImBusy(true);
    setImError(null);
    setImNotice(null);
    try {
      const qr = await api.startImFeishuQr();
      if (!mountedRef.current) return;
      setImFeishuQr(qr);
      if (qr.status === "success") {
        setImNotice("飞书应用已创建并绑定。");
        await loadImBindings();
      } else if (qr.status === "failed") {
        setImError(describeImBindingError(qr.error ?? "qr_failed", { hint: "飞书扫码注册失败，请重新生成二维码。" }));
      } else {
        setImNotice("请使用飞书 App 扫码创建并授权机器人应用。");
      }
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setImError(errorInfo(error));
    } finally {
      if (mountedRef.current) setImBusy(false);
    }
  }

  async function pollFeishuQr() {
    const current = imFeishuQr;
    if (!current || (current.status !== "pending" && current.status !== "qr_ready" && current.status !== "polling")) {
      return;
    }
    try {
      const qr = await api.getImFeishuQr(current.registrationId);
      if (!mountedRef.current) return;
      setImFeishuQr(qr);
      if (qr.status === "success") {
        setImNotice("飞书应用已创建并绑定。");
        await loadImBindings();
      } else if (qr.status === "failed") {
        setImError(describeImBindingError(qr.error ?? "qr_failed", { hint: "飞书扫码注册失败，请重新生成二维码。" }));
      }
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setImError(errorInfo(error));
    }
  }

  async function startImQr(platform: "qq" | "wechat") {
    if (imBusy) return;
    setImBusy(true);
    setImError(null);
    setImNotice(null);
    try {
      const qr = await api.startImQrBind(platform);
      if (!mountedRef.current) return;
      setImQr((current) => ({ ...current, [platform]: qr }));
      setImNotice(platform === "qq" ? "请使用 QQ 扫码完成绑定。" : "请使用微信扫码完成 iLink 绑定。");
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setImError(errorInfo(error));
    } finally {
      if (mountedRef.current) setImBusy(false);
    }
  }

  async function pollImQr(platform: "qq" | "wechat") {
    const current = imQr[platform];
    if (!current || (current.status !== "pending" && current.status !== "scanned")) return;
    try {
      const qr = await api.pollImQrBind(platform, current.taskId);
      if (!mountedRef.current) return;
      setImQr((value) => ({ ...value, [platform]: qr }));
      if (qr.status === "success") {
        setImNotice(platform === "qq" ? "QQ 绑定成功。" : "微信(iLink) 绑定成功。");
        setImToken(null);
        await loadImBindings();
      }
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setImError(errorInfo(error));
    }
  }

  async function unbindImPlatform(platform: string) {
    if (imBusy) return;
    if (!window.confirm("确认解绑？解绑后该 IM 用户将立即无法继续与云 Pi 对话。")) return;
    setImBusy(true);
    setImError(null);
    setImNotice(null);
    try {
      await api.deleteImBinding(platform);
      if (!mountedRef.current) return;
      setImToken(null);
      if (platform === "feishu") setImFeishuQr(null);
      if (platform === "qq" || platform === "wechat") {
        setImQr((current) => ({ ...current, [platform]: undefined }));
      }
      setImNotice("已解绑。该 IM 账号再发消息只会收到绑定引导。");
      await loadImBindings();
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setImError(errorInfo(error));
    } finally {
      if (mountedRef.current) setImBusy(false);
    }
  }

  function openMemoryView() {
    setView("memory");
    setDeleteConfirmOpen(false);
    setMemoryNotice(null);
    void loadMemories({ limit: memoryLimit });
  }

  function openConversationFromMemory(conversationId: string) {
    setView("chat");
    setDeleteConfirmOpen(false);
    void openConversation(conversationId);
  }

  async function deleteMemoryEntry(memory: MemoryEntry) {
    if (deletingMemoryId !== null) return;
    if (!window.confirm("确认删除这条记忆？删除后将不再被召回，且无法恢复。")) return;
    setDeletingMemoryId(memory.memoryId);
    setMemoryError(null);
    setMemoryNotice(null);
    try {
      await api.deleteMemory(memory.memoryId);
      if (!mountedRef.current) return;
      setMemories((current) => removeMemory(current, memory.memoryId));
      setMemoryTotal((total) => Math.max(0, total - 1));
      setMemoryNotice("记忆已删除，之后的回答不会再召回它。");
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (error instanceof HttpError && error.status === 404) {
        setMemories((current) => removeMemory(current, memory.memoryId));
        setMemoryTotal((total) => Math.max(0, total - 1));
        setMemoryNotice("该记忆已不存在，列表已更新。");
        return;
      }
      if (!isAbort(error)) {
        setMemoryError(
          error instanceof HttpError
            ? describeMemoryDeleteFailure(error.status, error.code)
            : errorInfo(error),
        );
      }
    } finally {
      if (mountedRef.current) setDeletingMemoryId(null);
    }
  }

  async function refreshAfterTerminal(turn: ActiveTurn) {
    try {
      const [conversationView, messagePage, conversationPage] = await Promise.all([
        api.getConversation(turn.conversationId),
        api.listMessages(turn.conversationId),
        api.listConversations({ limit: 50 }),
      ]);
      if (!mountedRef.current || activeRef.current !== turn) return;
      setConversation(conversationView);
      setMessages(terminalMessages(messagePage.messages));
      setMessageCursor(messagePage.nextCursor);
      setMessagesError(null);
      setConversations(sortConversations(conversationPage.conversations));
      setNextCursor(conversationPage.nextCursor);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (activeRef.current === turn) setMessagesError(errorInfo(error));
    } finally {
      // The streamed projection is disposable. Whether the refresh succeeded or
      // not, the server remains the only history source and no loading state is
      // allowed to stick around; a failed refresh is retried via the message
      // error notice / reopening the conversation.
      if (activeRef.current === turn) {
        activeRef.current = null;
        cancelFlush();
        setActiveTurn(null);
      }
    }
  }

  async function settleTurn(
    turn: ActiveTurn,
    text: string,
    phase: TurnPhase,
    failure: ErrorInfo | null,
  ): Promise<void> {
    if (activeRef.current !== turn) return;
    cancelFlush();
    const snapshot = turn.assembler.snapshot();
    if (snapshot.meta) {
      const meta = snapshot.meta;
      setTurnMetas((current) => ({ ...current, [turn.runId]: meta }));
    }
    if (snapshot.tools.length > 0) {
      // Keep the completed step list attached to its persisted message so the
      // finished state does not silently lose what the turn did.
      setLastTurnTools({ runId: turn.runId, tools: snapshot.tools });
    }
    setActiveTurn(activeView(turn, { text, phase, error: failure || (phase === "error" ? describeNetworkError() : null) }));
    await refreshAfterTerminal(turn);
  }

  async function recoverFromTerminal(turn: ActiveTurn): Promise<void> {
    try {
      let run = await api.getRun(turn.runId);
      const deadline = Date.now() + 6_000;
      while (run.status === "running" && Date.now() < deadline) {
        await sleep(500, turn.controller.signal);
        if (activeRef.current !== turn) return;
        run = await api.getRun(turn.runId);
      }
      if (activeRef.current !== turn) return;
      const phase: TurnPhase =
        run.status === "done" ? "done" : run.status === "cancelled" ? "cancelled" : "error";
      const failure = phase === "error" ? describeSseError("UPSTREAM_FAILED") : null;
      await settleTurn(turn, run.answer || turn.assembler.snapshot().text, phase, failure);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (activeRef.current === turn) {
        await settleTurn(turn, turn.assembler.snapshot().text, "error", errorInfo(error));
      }
    }
  }

  async function consumeTurn(turn: ActiveTurn) {
    let attempt = 0;
    while (activeRef.current === turn && !turn.controller.signal.aborted) {
      try {
        await api.streamEvents(turn.runId, {
          since: turn.assembler.lastSeq,
          signal: turn.controller.signal,
          onEvent: (event) => {
            if (activeRef.current !== turn) return;
            if (!turn.assembler.apply(event)) return;
            attempt = 0;
            scheduleFlush(turn);
          },
        });
        if (activeRef.current !== turn) return;
        const snapshot = turn.assembler.snapshot();
        if (snapshot.phase !== "streaming") {
          if (snapshot.error?.code === "EVENTS_EXPIRED") {
            await recoverFromTerminal(turn);
            return;
          }
          const failure =
            snapshot.phase === "error"
              ? snapshot.error
                ? describeSseError(snapshot.error.code, { retryAfterMs: snapshot.error.retryAfterMs })
                : describeNetworkError()
              : null;
          await settleTurn(turn, snapshot.text, snapshot.phase, failure);
          return;
        }
        throw new Error("event stream ended before a terminal event");
      } catch (error) {
        if (turn.controller.signal.aborted || activeRef.current !== turn || isAbort(error)) return;
        if (error instanceof HttpError) {
          if (error.needsLogin) {
            await handleAuthLoss();
            return;
          }
          if (error.isEventsExpired) {
            await recoverFromTerminal(turn);
            return;
          }
          if (error.status === 404 || error.status === 403 || error.status === 400) {
            await settleTurn(turn, turn.assembler.snapshot().text, "error", error.info);
            return;
          }
        }
        attempt += 1;
        if (attempt > 6) {
          await settleTurn(turn, turn.assembler.snapshot().text, "error", describeNetworkError());
          return;
        }
        if (activeRef.current === turn) {
          setActiveTurn(activeView(turn, { phase: "reconnecting", error: describeNetworkError() }));
        }
        try {
          await sleep(backoffDelay(attempt, { baseMs: 500, maxMs: 10_000, jitter: 1 }), turn.controller.signal);
        } catch {
          return;
        }
      }
    }
  }

  function startTurn(
    conversationId: string,
    runId: string,
    userText: string,
    attachments: DisplayAttachment[],
  ) {
    stopActiveTurn();
    const turn: ActiveTurn = {
      runId,
      conversationId,
      userText,
      attachments,
      assembler: createTurnAssembler(0),
      controller: new AbortController(),
    };
    activeRef.current = turn;
    setActiveTurn(activeView(turn));
    void consumeTurn(turn);
  }

  async function openConversation(conversationId: string) {
    stopActiveTurn();
    releasePendingAttachments();
    clearAttachmentHistory();
    setDeleteConfirmOpen(false);
    setSelectedId(conversationId);
    setConversation(null);
    setMessages([]);
    setMessageCursor(null);
    setMessagesError(null);
    setMessagesLoading(true);
    setActionError(null);
    setNotice(null);
    setRenaming(false);
    try {
      const [conversationView, messagePage] = await Promise.all([
        api.getConversation(conversationId),
        api.listMessages(conversationId),
      ]);
      if (!mountedRef.current) return;
      setConversation(conversationView);
      setMessages(terminalMessages(messagePage.messages));
      setMessageCursor(messagePage.nextCursor);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (error instanceof HttpError && error.status === 404) {
        setConversations((current) => removeConversation(current, conversationId));
        setSelectedId(null);
      }
      if (!isAbort(error)) setMessagesError(errorInfo(error));
    } finally {
      if (mountedRef.current) setMessagesLoading(false);
    }
  }

  async function loadOlderMessages() {
    if (!selectedId || messageCursor === null || messagesLoading) return;
    setMessagesLoading(true);
    setMessagesError(null);
    try {
      const page = await api.listMessages(selectedId, { before: messageCursor });
      if (!mountedRef.current) return;
      setMessages((current) => mergeOlderMessages(terminalMessages(page.messages), current));
      setMessageCursor(page.nextCursor);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setMessagesError(errorInfo(error));
    } finally {
      if (mountedRef.current) setMessagesLoading(false);
    }
  }

  function releasePendingAttachments() {
    for (const controller of uploadControllersRef.current.values()) controller.abort();
    uploadControllersRef.current.clear();
    for (const attachment of pendingRef.current) revokePreview(attachment.previewUrl);
    setPendingAttachments([]);
    setAttachmentError(null);
  }

  function clearAttachmentHistory() {
    for (const attachments of Object.values(attachmentHistoryRef.current)) {
      for (const attachment of attachments) revokePreview(attachment.previewUrl);
    }
    setAttachmentHistory({});
  }

  async function uploadPendingAttachment(item: PendingAttachment, conversationId: string) {
    const controller = new AbortController();
    uploadControllersRef.current.set(item.localId, controller);
    setPendingAttachments((current) =>
      current.map((entry) =>
        entry.localId === item.localId ? { ...entry, status: "uploading", progress: 0, error: null } : entry,
      ),
    );
    try {
      const uploaded = await api.uploadAttachment(conversationId, item.file, {
        signal: controller.signal,
        onProgress: (loaded, total) => {
          if (!mountedRef.current) return;
          const progress = total > 0 ? Math.min(1, loaded / total) : 0;
          setPendingAttachments((current) =>
            current.map((entry) => (entry.localId === item.localId ? { ...entry, progress } : entry)),
          );
        },
      });
      if (!mountedRef.current) return;
      setPendingAttachments((current) =>
        current.map((entry) =>
          entry.localId === item.localId
            ? {
                ...entry,
                status: "ready",
                progress: 1,
                attachmentId: uploaded.attachmentId,
                filename: uploaded.filename ?? entry.filename,
                size: uploaded.size,
              }
            : entry,
        ),
      );
    } catch (error) {
      if (isAbort(error)) return;
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!mountedRef.current) return;
      const info = error instanceof HttpError ? error.info : describeNetworkError();
      setPendingAttachments((current) =>
        current.map((entry) =>
          entry.localId === item.localId ? { ...entry, status: "error", error: info } : entry,
        ),
      );
      setAttachmentError([info.title, info.detail, info.action].filter(Boolean).join(" "));
    } finally {
      if (uploadControllersRef.current.get(item.localId) === controller) {
        uploadControllersRef.current.delete(item.localId);
      }
    }
  }

  function handleAttachmentSelection(files: FileList | null) {
    const selected = files ? Array.from(files) : [];
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (documentInputRef.current) documentInputRef.current.value = "";
    if (selected.length === 0 || !conversation) return;
    const supportsVision = modelSupportsVision(currentModel(conversation, modelsPage));
    const accepted: Array<{ file: File; kind: AttachmentKind }> = [];
    const reasons: string[] = [];
    for (const file of selected) {
      const existing = [
        ...pendingRef.current.map((entry) => ({ kind: entry.kind })),
        ...accepted.map((entry) => ({ kind: entry.kind })),
      ];
      const result = validateAttachment(file, { existing, supportsVision });
      if (!result.ok) {
        reasons.push(result.reason);
        continue;
      }
      accepted.push({ file, kind: result.kind });
    }
    setAttachmentError(reasons.length > 0 ? reasons.join(" ") : null);
    if (accepted.length === 0) return;
    const conversationId = conversation.conversationId;
    const items: PendingAttachment[] = accepted.map(({ file, kind }) => ({
      localId: createLocalAttachmentId(),
      file,
      kind,
      filename: file.name || "未命名文件",
      size: file.size,
      previewUrl: kind === "image" ? URL.createObjectURL(file) : null,
      status: "uploading",
      progress: 0,
      attachmentId: null,
      error: null,
    }));
    setPendingAttachments((current) => [...current, ...items]);
    for (const item of items) void uploadPendingAttachment(item, conversationId);
  }

  function removePendingAttachment(localId: string) {
    const controller = uploadControllersRef.current.get(localId);
    if (controller) {
      controller.abort();
      uploadControllersRef.current.delete(localId);
    }
    const target = pendingRef.current.find((entry) => entry.localId === localId);
    if (target) revokePreview(target.previewUrl);
    setPendingAttachments((current) => current.filter((entry) => entry.localId !== localId));
  }

  function retryPendingAttachment(localId: string) {
    if (!conversation) return;
    const target = pendingRef.current.find((entry) => entry.localId === localId);
    if (!target || target.status !== "error") return;
    void uploadPendingAttachment(target, conversation.conversationId);
  }

  async function changeModel(modelId: string) {
    if (!conversation || switchingModel || modelId === conversation.modelId) return;
    const next = modelsPage?.models.find((model) => model.modelId === modelId) ?? null;
    if (!next) return;
    if (!next.supportsVision && pendingRef.current.some((entry) => entry.kind === "image")) {
      setAttachmentError("请先移除待发送的图片，再切换到不支持图片的模型。");
      return;
    }
    setSwitchingModel(true);
    setActionError(null);
    setNotice(null);
    try {
      const updated = await api.updateConversationModel(conversation.conversationId, modelId);
      if (!mountedRef.current) return;
      setConversation(updated);
      setConversations((current) => upsertConversation(current, updated));
      setNotice(`已切换到 ${modelLabel(next)}，下次发送生效。`);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setActionError(errorInfo(error));
    } finally {
      if (mountedRef.current) setSwitchingModel(false);
    }
  }

  async function createConversation() {
    stopActiveTurn();
    releasePendingAttachments();
    clearAttachmentHistory();
    setDeleteConfirmOpen(false);
    setActionError(null);
    setNotice(null);
    try {
      const created = await api.createConversation();
      if (!mountedRef.current) return;
      setConversations((current) => upsertConversation(current, created));
      setSelectedId(created.conversationId);
      setConversation(created);
      setMessages([]);
      setMessageCursor(null);
      setMessagesError(null);
      setRenaming(false);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setActionError(errorInfo(error));
    }
  }

  async function sendMessage() {
    const content = draft.trim();
    if (content === "" || sending) return;
    if (activeRef.current) {
      setActionError(describeSseError("CONFLICT"));
      return;
    }
    const attachments = pendingRef.current;
    if (attachments.some((attachment) => attachment.status !== "ready")) {
      setAttachmentError("请等待附件上传完成；上传失败的附件请重试或移除后再发送。");
      return;
    }
    const attachmentIds = attachments
      .map((attachment) => attachment.attachmentId)
      .filter((id): id is string => Boolean(id));
    const displayAttachments: DisplayAttachment[] = attachments.map((attachment) => ({
      kind: attachment.kind,
      filename: attachment.filename,
      size: attachment.size,
      previewUrl: attachment.previewUrl,
    }));
    setSending(true);
    setActionError(null);
    setNotice(null);
    try {
      let conversationId = selectedId;
      if (!conversationId) {
        const created = await api.createConversation();
        conversationId = created.conversationId;
        setConversations((current) => upsertConversation(current, created));
        setSelectedId(created.conversationId);
        setConversation(created);
        setMessages([]);
      }
      const clientRequestId = createClientRequestId();
      const result = await api.appendMessage(conversationId, content, { clientRequestId, attachmentIds });
      if (!mountedRef.current) return;
      setDraft("");
      setAttachmentError(null);
      // Preview URLs move from the pending list to the rendered turn; ownership
      // is released when that turn settles or is replaced.
      setPendingAttachments([]);
      setAttachmentHistory((current) => ({ ...current, [result.runId]: displayAttachments }));
      const truncation = truncationNotice(result.truncatedAttachmentIds);
      if (truncation) setNotice(truncation);
      // The in-flight turn is rendered from the stream, not as a fabricated
      // history message. Once terminal, GET messages supplies the server copy.
      startTurn(conversationId, result.runId, content, displayAttachments);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setActionError(errorInfo(error));
    } finally {
      if (mountedRef.current) setSending(false);
    }
  }

  async function cancelActiveTurn() {
    const turn = activeRef.current;
    if (!turn) return;
    setActiveTurn((current) => (current ? { ...current, phase: "cancelling" } : current));
    setActionError(null);
    try {
      await api.cancelRun(turn.runId);
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (error instanceof HttpError && error.status === 404) {
        await recoverFromTerminal(turn);
        return;
      }
      if (!isAbort(error)) setActionError(errorInfo(error));
    }
    window.setTimeout(() => {
      if (activeRef.current === turn && turn.assembler.snapshot().phase === "streaming") {
        void recoverFromTerminal(turn);
      }
    }, 3_000);
  }

  async function submitRename() {
    if (!conversation) return;
    const title = renameValue.trim();
    if (title === "" || title === conversation.title) {
      setRenaming(false);
      return;
    }
    try {
      const updated = await api.renameConversation(conversation.conversationId, title);
      if (!mountedRef.current) return;
      setConversation(updated);
      setConversations((current) => upsertConversation(current, updated));
      setRenaming(false);
      setNotice("会话已重命名");
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (!isAbort(error)) setActionError(errorInfo(error));
    }
  }

  function requestDeleteConversation() {
    if (!conversation) return;
    setDeleteCascadeMemory(false);
    setDeleteConfirmOpen(true);
  }

  async function performDeleteConversation() {
    if (!conversation) return;
    const conversationId = conversation.conversationId;
    const cascadeMemory = deleteCascadeMemory;
    setDeleteConfirmOpen(false);
    stopActiveTurn();
    releasePendingAttachments();
    clearAttachmentHistory();
    setActionError(null);
    try {
      await api.deleteConversation(conversationId, { cascadeMemory });
      if (!mountedRef.current) return;
      setConversations((current) => removeConversation(current, conversationId));
      setSelectedId(null);
      setConversation(null);
      setMessages([]);
      setMessageCursor(null);
      setNotice(
        cascadeMemory
          ? "会话及相关记忆已删除。"
          : "会话已删除；由它产生的记忆已保留，来源链接会显示为已删除。",
      );
        if (memoryLoaded) void loadMemories({ limit: memoryLimit });
    } catch (error) {
      if (error instanceof HttpError && error.needsLogin) {
        await handleAuthLoss();
        return;
      }
      if (error instanceof HttpError && error.status === 404) {
        setConversations((current) => removeConversation(current, conversationId));
        setSelectedId(null);
        setConversation(null);
        setMessages([]);
        setNotice("会话已不存在");
      if (memoryLoaded) void loadMemories({ limit: memoryLimit });
        return;
      }
      if (!isAbort(error)) setActionError(errorInfo(error));
    }
  }

  async function logout() {
    try {
      await api.logout();
    } catch {
      // A local logout still drops the UI state; the session cookie is cleared
      // best-effort by the server. Never retain conversation data in the view.
    }
    stopActiveTurn();
    releasePendingAttachments();
    clearAttachmentHistory();
    setSession("anonymous");
    setSubject("");
    setView("chat");
    setConversations([]);
    setNextCursor(null);
    setSelectedId(null);
    setConversation(null);
    setMessages([]);
    setActiveTurn(null);
    setMemories([]);
    setMemoryTotal(0);
    setMemoryLimit(MEMORY_PAGE_SIZE);
    setMemoryLoaded(false);
    setMemoryError(null);
    setMemoryNotice(null);
    setDeletingMemoryId(null);
    setDeleteConfirmOpen(false);
    setTurnMetas({});
    setLastTurnTools(null);
    setModelManagerOpen(false);
    resetModelDiscovery();
    setModelMenuOpen(false);
  }

  const cancellable =
    activeTurn !== null &&
    (activeTurn.phase === "streaming" || activeTurn.phase === "reconnecting" || activeTurn.phase === "cancelling");

  const feishuBinding = imBindings?.platforms.find((item) => item.platform === "feishu") ?? null;

  const availableModels = modelsPage?.models ?? [];
  const activeModel = currentModel(conversation, modelsPage);
  const supportsVision = modelSupportsVision(activeModel);
  const modelSelectValue =
    conversation?.modelId ?? activeModel?.modelId ?? modelsPage?.defaultModelId ?? "";
  const selectedModelInfo =
    availableModels.find((model) => model.modelId === modelSelectValue) ?? null;
  const selectedModelName = selectedModelInfo
    ? modelLabel(selectedModelInfo)
    : modelSelectValue;
  const modelSwitchDisabled = switchingModel || activeTurn !== null;
  const insertDisabled = !conversation || sending || activeTurn !== null || switchingModel;
  const hasPendingUpload = pendingAttachments.some((attachment) => attachment.status === "uploading");
  const hasPendingFailure = pendingAttachments.some((attachment) => attachment.status === "error");
  const canSend =
    !sending &&
    activeTurn === null &&
    draft.trim() !== "" &&
    !hasPendingUpload &&
    !hasPendingFailure;

  function renderQrCard(platform: "qq" | "wechat", title: string) {
    const binding = imBindings?.platforms.find((item) => item.platform === platform) ?? null;
    const qr = imQr[platform];
    const bound = binding?.status === "bound";
    const invalid = binding?.status === "invalid";
    const sidecarConfigured = imBindings?.qr?.configured ?? imBindings?.sidecar?.configured !== false;
    const transportLabel = (imBindings?.transport ?? imBindings?.qr?.transport) === "octop" ? "octop sidecar" : "Node 原生";
    const active = qr?.status === "pending" || qr?.status === "scanned";
    return (
      <div className="memory-card" key={platform}>
        <div className="memory-footer">
          <div>
            <strong>{title}</strong>
            <p className="muted small">
              使用你本人的 {title} 扫码，把该 IM 身份绑定到当前 Mira 账号。绑定后由你发起私聊才会得到回答；其他未绑定用户只会收到绑定引导。
            </p>
          </div>
          <span className={bound ? "binding-status is-bound" : "binding-status"}>
            {bound ? "已绑定" : !sidecarConfigured ? "未配置" : invalid ? "需重新扫码" : "未绑定"}
          </span>
        </div>

        {!sidecarConfigured ? (
          <p className="muted small">
            服务端尚未启用 {title} 扫码绑定（当前 transport：{transportLabel}）。请确认已安装原生依赖或配置
            <code> CLOUD_AGENT_IM_TRANSPORT</code>。
          </p>
        ) : null}

        {bound ? (
          <div className="memory-meta muted small">
            <span>绑定于 {binding?.boundAt ? relativeTime(binding.boundAt) : "未知"}</span>
            <span>最近活跃 {binding?.lastActiveAt ? relativeTime(binding.lastActiveAt) : "暂无"}</span>
            {binding?.externalUserIdMasked ? <span>IM 用户 {binding.externalUserIdMasked}</span> : null}
          </div>
        ) : null}

        {qr && !bound ? (
          <div className="im-token">
            <p className="muted small">
              {QR_STATUS_TEXT[qr.status]}
              {active ? (
                <>
                  {" · "}
                  <Countdown expiresAt={qr.expiresAt} active={active} />
                </>
              ) : null}
            </p>
            {qr.qrcodeImageUrl ? (
              <img className="im-qr" src={qr.qrcodeImageUrl} alt={`${title} 绑定二维码`} />
            ) : qr.qrcodeUrl && active ? (
              <div className="im-qr-wrap">
                <QRCodeSVG value={qr.qrcodeUrl} size={180} level="M" marginSize={2} title={`${title} 绑定二维码`} />
              </div>
            ) : null}
            {qr.status === "failed" ? (
              <p className="notice notice-transient small" role="alert">
                {qrFailureText(qr.error, qr.errorSummary)}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="memory-footer">
          {bound ? (
            <button
              type="button"
              className="danger small"
              onClick={() => void unbindImPlatform(platform)}
              disabled={imBusy}
            >
              解绑{title}
            </button>
          ) : (
            <button
              type="button"
              className="primary small"
              onClick={() => void startImQr(platform)}
              disabled={imBusy || !sidecarConfigured}
            >
              {imBusy ? "正在请求…" : qr ? "重新生成二维码" : "生成二维码"}
            </button>
          )}
          {invalid ? <span className="muted small">原凭据已失效，请重新扫码。</span> : null}
        </div>
      </div>
    );
  }

  function renderFeishuCard() {
    const binding = feishuBinding;
    const capability = imBindings?.feishu;
    const qr = imFeishuQr;
    const bound = binding?.status === "bound";
    const invalid = binding?.status === "invalid";
    const configured = capability?.configured ?? false;
    const registrationAvailable = capability?.registrationAvailable ?? true;
    const active = qr?.status === "pending" || qr?.status === "qr_ready" || qr?.status === "polling";
    const requiredEnv = capability?.requiredEnv ?? ["FEISHU_APP_ID", "FEISHU_APP_SECRET"];
    return (
      <div className="memory-card">
        <div className="memory-footer">
          <div>
            <strong>飞书</strong>
            <p className="muted small">
              使用飞书 App 扫码创建并授权机器人应用，凭证由扫码直接产生；通道使用 WebSocket 长连接，不需要公网回调地址。绑定后由你发起私聊才会得到回答。
            </p>
          </div>
          <span className={bound ? "binding-status is-bound" : "binding-status"}>
            {bound ? "已绑定" : !registrationAvailable ? "未配置" : invalid ? "需重新扫码" : configured ? "已配置" : "未配置"}
          </span>
        </div>

        {!configured && !registrationAvailable ? (
          <p className="muted small">
            飞书应用未配置，且服务端未启用扫码注册。请设置
            {requiredEnv.map((name) => (
              <code key={name}> {name}</code>
            ))}
            后重启服务。
          </p>
        ) : null}
        {!configured && registrationAvailable ? (
          <p className="muted small">
            尚未配置飞书应用；扫码认证后将自动创建。也可预先设置
            {requiredEnv.map((name) => (
              <code key={name}> {name}</code>
            ))}
            。
          </p>
        ) : null}
        {configured && capability?.appIdMasked ? (
          <p className="muted small">当前应用：{capability.appIdMasked}（重新扫码可更新配置）</p>
        ) : null}

        {bound ? (
          <div className="memory-meta muted small">
            <span>绑定于 {binding?.boundAt ? relativeTime(binding.boundAt) : "未知"}</span>
            <span>最近活跃 {binding?.lastActiveAt ? relativeTime(binding.lastActiveAt) : "暂无"}</span>
            {binding?.externalUserIdMasked ? <span>飞书用户 {binding.externalUserIdMasked}</span> : null}
          </div>
        ) : null}

        {qr && !bound ? (
          <div className="im-token">
            <p className="muted small">
              {FEISHU_QR_STATUS_TEXT[qr.status]}
              {active && qr.qrcodeUrl ? (
                <>
                  {" · "}
                  <Countdown expiresAt={qr.expiresAt} active={active} />
                </>
              ) : null}
            </p>
            {qr.qrcodeUrl && active ? (
              <div className="im-qr-wrap">
                <QRCodeSVG value={qr.qrcodeUrl} size={180} level="M" marginSize={2} title="飞书绑定二维码" />
              </div>
            ) : null}
            {qr.status === "failed" || qr.status === "expired" ? (
              <p className="notice notice-transient small" role="alert">
                {qrFailureText(qr.error, undefined)}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="memory-footer">
          {bound ? (
            <button
              type="button"
              className="danger small"
              onClick={() => void unbindImPlatform("feishu")}
              disabled={imBusy}
            >
              解绑飞书
            </button>
          ) : (
            <button
              type="button"
              className="primary small"
              onClick={() => void startFeishuQr()}
              disabled={imBusy || !registrationAvailable}
            >
              {imBusy ? "正在生成…" : qr && active ? "重新生成二维码" : "生成飞书二维码"}
            </button>
          )}
          {invalid ? <span className="muted small">原凭据已失效，请重新扫码。</span> : null}
        </div>

        {!bound ? (
          <details className="im-fallback">
            <summary>扫码失败？使用绑定码兜底</summary>
            <div className="memory-footer">
              <button
                type="button"
                className="secondary small"
                onClick={() => void generateImBindToken()}
                disabled={imBusy}
              >
                {imToken ? "重新生成绑定码" : "生成绑定码"}
              </button>
            </div>
            {imToken ? (
              <div className="im-token">
                <p className="muted small">绑定码（{relativeTime(imToken.expiresAt)} 过期）</p>
                <code className="im-code">{imToken.command}</code>
                <ol className="im-steps">
                  {imToken.instructions.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ol>
                {imToken.appLink ? (
                  <a className="primary small button" href={imToken.appLink} target="_blank" rel="noreferrer">
                    打开飞书机器人
                  </a>
                ) : null}
              </div>
            ) : null}
          </details>
        ) : null}
      </div>
    );
  }

  function renderModelManager() {
    if (!modelManagerOpen) return null;
    return (
              <section className="model-manager" aria-label="模型管理">
                <div className="model-manager-head">
                  <h3>模型管理</h3>
                  <div className="model-manager-head-actions">
                    <button type="button" className="secondary small" onClick={() => void loadAdminModels()} disabled={adminModelsLoading}>
                      {adminModelsLoading ? "刷新中…" : "刷新"}
                    </button>
                    <button
                      type="button"
                      className="secondary small"
                      onClick={() => {
                        setModelManagerOpen(false);
                        setEditingModelId(null);
                        setModelForm(emptyModelForm());
                        resetModelDiscovery();
                      }}
                    >
                      关闭
                    </button>
                  </div>
                </div>
                <p className="muted small">
                  密钥只保存在服务端，保存后仅显示“已配置”。停用或删除默认模型前需先指定新的默认模型。
                </p>
                {adminModelNotice ? (
                  <div className="notice notice-success" role="status">
                    <span>{adminModelNotice}</span>
                  </div>
                ) : null}
                {adminModelsError ? <ErrorNotice info={adminModelsError} /> : null}

                <ul className="model-manager-list">
                  {adminModels.map((model) => (
                    <li key={model.id} className={`model-manager-item${model.enabled ? "" : " model-manager-item-disabled"}`}>
                      <div className="model-manager-meta">
                        <strong>{model.name || model.id}</strong>
                        <span className="muted small">
                          {model.id} · {model.provider}/{model.modelId} · 上下文 {model.contextWindow} · 输出 {model.maxOutputTokens}
                        </span>
                        <span className="model-badges">
                          {model.isDefault ? <span className="model-badge">默认</span> : null}
                          {model.enabled ? <span className="model-badge">已启用</span> : <span className="model-badge model-badge-off">已停用</span>}
                          {model.supportsVision ? <span className="model-badge">支持图片</span> : null}
                          <span className={`model-badge${model.hasApiKey ? "" : " model-badge-off"}`}>
                            {model.hasApiKey ? "已配置密钥" : "未配置密钥"}
                          </span>
                        </span>
                      </div>
                      <div className="model-manager-actions">
                        <button type="button" className="secondary small" onClick={() => beginEditModel(model)}>
                          编辑
                        </button>
                        {!model.isDefault ? (
                          <button type="button" className="secondary small" onClick={() => void setDefaultModel(model)}>
                            设为默认
                          </button>
                        ) : null}
                        <button type="button" className="secondary small" onClick={() => void toggleModel(model)}>
                          {model.enabled ? "停用" : "启用"}
                        </button>
                        <button type="button" className="danger small" onClick={() => void removeModel(model)}>
                          删除
                        </button>
                      </div>
                    </li>
                  ))}
                  {!adminModelsLoading && adminModels.length === 0 ? (
                    <li className="muted small">还没有模型，使用下方表单新增。</li>
                  ) : null}
                </ul>

                <form className="model-form" onSubmit={(event) => void submitModelForm(event)}>
                  <h4>{editingModelId ? `编辑模型 ${editingModelId}` : "新增模型"}</h4>
                  <div className="model-form-grid">
                    <label>
                      <span className="muted small">模型 ID</span>
                      <input
                        value={modelForm.id}
                        onChange={(event) => setModelForm((form) => ({ ...form, id: event.target.value }))}
                        disabled={Boolean(editingModelId)}
                        placeholder="例如 chat-small"
                        maxLength={128}
                      />
                    </label>
                    <label>
                      <span className="muted small">展示名称</span>
                      <input
                        value={modelForm.name}
                        onChange={(event) => setModelForm((form) => ({ ...form, name: event.target.value }))}
                        placeholder="例如 Chat Small"
                        maxLength={200}
                      />
                    </label>
                    <label>
                      <span className="muted small">Provider</span>
                      <input
                        value={modelForm.provider}
                        onChange={(event) => setModelForm((form) => ({ ...form, provider: event.target.value }))}
                        placeholder="留空使用模型 ID"
                        maxLength={100}
                      />
                    </label>
                    <label className="model-form-wide">
                      <span className="muted small">Base URL</span>
                      <input
                        value={modelForm.baseUrl}
                        onChange={(event) => setModelForm((form) => ({ ...form, baseUrl: event.target.value }))}
                        placeholder={editingModelId ? "留空则不修改" : "https://llm.example.com/v1"}
                      />
                    </label>
                    <label className="model-form-wide">
                      <span className="muted small">API 密钥</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={modelForm.apiKey}
                        onChange={(event) => setModelForm((form) => ({ ...form, apiKey: event.target.value }))}
                        placeholder={editingModelId ? "留空则不修改" : "仅保存在服务端"}
                      />
                    </label>
                    <div className="model-form-wide model-discover-field">
                      <div className="model-discover-input-row">
                        <label>
                          <span className="muted small">上游模型 ID</span>
                          <input
                            value={modelForm.modelId}
                            onChange={(event) =>
                              setModelForm((form) => ({ ...form, modelId: event.target.value }))
                            }
                            placeholder="留空使用模型 ID"
                            maxLength={200}
                          />
                        </label>
                        <button
                          type="button"
                          className="secondary small model-discover-button"
                          onClick={() => void fetchModelList()}
                          disabled={modelDiscoverLoading}
                          aria-label="从服务器获取模型列表"
                        >
                          {modelDiscoverLoading ? "获取中…" : "获取模型列表"}
                        </button>
                      </div>
                      {modelDiscoverResult ? (
                        <select
                          className="model-discover-select"
                          aria-label="从服务器选择模型"
                          value={
                            modelDiscoverResult.models.some((model) => model.id === modelForm.modelId)
                              ? modelForm.modelId
                              : ""
                          }
                          onChange={(event) => {
                            const selected = event.target.value;
                            if (!selected) return;
                            setModelForm((form) => {
                              const autofill = autofillModelId(form.id, selected);
                              return {
                                ...form,
                                modelId: selected,
                                ...(autofill ? { id: autofill } : {}),
                              };
                            });
                          }}
                        >
                          <option value="">从服务器选择模型…</option>
                          {modelDiscoverResult.models.map((model) => (
                            <option key={model.id} value={model.id}>
                              {model.ownedBy ? `${model.id} · ${model.ownedBy}` : model.id}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      {modelDiscoverResult && modelDiscoveryNotice(modelDiscoverResult) ? (
                        <p className="muted small model-discover-notice">
                          {modelDiscoveryNotice(modelDiscoverResult)}
                        </p>
                      ) : null}
                      {modelDiscoverError ? (
                        <p className="notice notice-transient small model-discover-notice" role="alert">
                          获取失败：{modelDiscoverError}
                        </p>
                      ) : null}
                    </div>
                    <label>
                      <span className="muted small">上下文上限</span>
                      <input
                        inputMode="numeric"
                        value={modelForm.contextWindow}
                        onChange={(event) => setModelForm((form) => ({ ...form, contextWindow: event.target.value }))}
                        placeholder="131072"
                      />
                    </label>
                    <label>
                      <span className="muted small">输出上限</span>
                      <input
                        inputMode="numeric"
                        value={modelForm.maxOutputTokens}
                        onChange={(event) => setModelForm((form) => ({ ...form, maxOutputTokens: event.target.value }))}
                        placeholder="4096"
                      />
                    </label>
                  </div>
                  <div className="model-form-checks">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={modelForm.supportsVision}
                        onChange={(event) => setModelForm((form) => ({ ...form, supportsVision: event.target.checked }))}
                      />
                      支持图片
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={modelForm.enabled}
                        onChange={(event) => setModelForm((form) => ({ ...form, enabled: event.target.checked }))}
                      />
                      启用
                    </label>
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        checked={modelForm.isDefault}
                        onChange={(event) => setModelForm((form) => ({ ...form, isDefault: event.target.checked }))}
                      />
                      设为默认
                    </label>
                  </div>
                  <div className="model-form-actions">
                    <button type="submit" className="primary small" disabled={modelSaving}>
                      {modelSaving ? "保存中…" : editingModelId ? "保存修改" : "新增模型"}
                    </button>
                    {editingModelId ? (
                      <button
                        type="button"
                        className="secondary small"
                        onClick={() => {
                          setEditingModelId(null);
                          setModelForm(emptyModelForm());
                          resetModelDiscovery();
                        }}
                      >
                        取消编辑
                      </button>
                    ) : null}
                  </div>
                </form>
              </section>
    );
  }

  if (session === "checking") {
    return (
      <div className="auth-shell">
        <div className="auth-topbar">
          <WebClipButton />
        </div>
        <main className="auth-main">
          <div className="auth-card card">
            <PiBadge size="xl" />
            <h1>烤派 Mira Cloud Pi</h1>
            <p>正在检查登录状态…</p>
          </div>
        </main>
      </div>
    );
  }

  if (session === "anonymous") {
    return (
      <div className="auth-shell">
        <div className="auth-topbar">
          <WebClipButton />
        </div>
        <main className="auth-main">
          <div className="auth-card card">
            <PiBadge size="xl" />
            <h1>烤派 Mira Cloud Pi</h1>
            <p>{sessionHint || "需要 Mira ID 登录后才能使用云 Agent 对话。"}</p>
            <a className="primary button" href="/oauth/start">
              使用 Mira ID 登录
            </a>
          </div>
        </main>
      </div>
    );
  }

  if (session === "offline") {
    return (
      <div className="auth-shell">
        <div className="auth-topbar">
          <WebClipButton />
        </div>
        <main className="auth-main">
          <div className="auth-card card">
            <PiBadge size="xl" />
            <h1>烤派 Mira Cloud Pi</h1>
            <p>暂时无法连接 Cloud Pi 服务。</p>
            <button type="button" className="secondary" onClick={() => void bootstrap()}>
              重新连接
            </button>
          </div>
        </main>
      </div>
    );
  }

  const activeTab: "chat" | "memory" | "schedules" | "me" =
    view === "chat" ? "chat" : view === "memory" ? "memory" : view === "schedules" ? "schedules" : "me";
  const showMobileRefresh = view === "chat" || view === "memory" || view === "im";

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand">
          <PiBadge size="md" online />
          <div className="brand-copy">
            <h1>
              Mira <span className="brand-cloud">Cloud Pi</span>
            </h1>
            <p className="muted small brand-account">账号：{subject || "已登录"}</p>
          </div>
        </div>
        <div className="header-actions desktop-nav" aria-label="主导航">
          <button
            type="button"
            className={`nav-pill${view === "chat" ? " is-active" : ""}`}
            onClick={() => setView("chat")}
          >
            对话
          </button>
          <button
            type="button"
            className={`nav-pill${view === "memory" ? " is-active" : ""}`}
            onClick={openMemoryView}
          >
            记忆
          </button>
          <button
            type="button"
            className={`nav-pill${view === "schedules" ? " is-active" : ""}`}
            onClick={() => setView("schedules")}
          >
            定时任务
          </button>
          <button
            type="button"
            className={`nav-pill${view === "im" ? " is-active" : ""}`}
            onClick={openImView}
          >
            IM 绑定
          </button>
          <WebClipButton />
          <button type="button" className="secondary small" onClick={() => void logout()}>
            退出登录
          </button>
        </div>
        <div className="mobile-topbar-actions">
          {showMobileRefresh ? (
            <button type="button" className="icon-button" aria-label="刷新" title="刷新" onClick={refreshCurrentView}>
              <IconRefresh />
            </button>
          ) : null}
        </div>
      </header>

      <main className="app-main">
        {view === "schedules" ? (
          <Schedules api={api} />
        ) : view === "im" ? (
          <div className="workspace memory-workspace">
            <section className="memory" aria-label="IM 绑定">
              <div className="memory-header">
                <div>
                  <button type="button" className="secondary small mobile-back" onClick={openMeView}>
                    <IconArrowLeft /> 我的
                  </button>
                  <h2>IM 绑定</h2>
                  <p className="muted small">
                    绑定后可从对应的 IM 私聊直接与云 Pi 对话，消息归属当前 Mira 账号。飞书、QQ 与微信(iLink) 都使用扫码绑定；飞书应用由扫码直接创建，QQ/微信二维码由独立 sidecar 生成。绑定码仅作为飞书扫码失败时的兜底。
                  </p>
                </div>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => void loadImBindings()}
                  disabled={imLoading}
                >
                  刷新
                </button>
              </div>

              {imNotice ? (
                <div className="notice notice-success" role="status">
                  <span>{imNotice}</span>
                </div>
              ) : null}
              {imError ? <ErrorNotice info={imError} onRetry={() => void loadImBindings()} /> : null}
              {imLoading && !imBindings ? <p className="muted small">正在加载绑定状态…</p> : null}

              {imBindings ? (
                <>
                  {renderFeishuCard()}
                  {renderQrCard("qq", "QQ")}
                  {renderQrCard("wechat", "微信(iLink)")}
                </>
              ) : null}
            </section>
          </div>
        ) : view === "memory" ? (
          <div className="workspace memory-workspace">
            <section className="memory" aria-label="跨会话记忆">
              <div className="memory-header">
                <div>
                  <h2>记忆</h2>
                  <p className="muted small">
                    跨会话记忆 · 共 {memoryTotal} 条。按最近使用排序。删除后，后续回答不会再召回；已产生的历史回答不会改写。删除会话默认保留由它产生的记忆。
                  </p>
                </div>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => void loadMemories({ limit: memoryLimit })}
                  disabled={memoryLoading}
                >
                  刷新
                </button>
              </div>

              {memoryNotice ? (
                <div className="notice notice-success" role="status">
                  <span>{memoryNotice}</span>
                  <button type="button" className="link-button" onClick={() => setMemoryNotice(null)}>
                    关闭
                  </button>
                </div>
              ) : null}

              {memoryError ? (
                <ErrorNotice info={memoryError} onRetry={() => void loadMemories({ limit: memoryLimit })} />
              ) : null}

              {memoryLoading && memories.length === 0 ? (
                <p className="muted small">正在加载记忆…</p>
              ) : null}

              {!memoryLoading && memories.length === 0 && !memoryError ? (
                <div className="empty-chat">
                  <h2>还没有跨会话记忆</h2>
                  <p className="muted">当对话中值得长期记住的信息被写入后，会显示在这里。</p>
                </div>
              ) : null}

              <ul className="memory-list">
                {memories.map((memory) => (
                  <li key={memory.memoryId} className="memory-card">
                    <div className="memory-content">{memory.content}</div>
                    <div className="memory-meta muted small">
                      <span>创建于 {relativeTime(memory.createdAt)}</span>
                      <span>最近使用 {relativeTime(memory.lastUsedAt)}</span>
                    </div>
                    <div className="memory-footer">
                      {memory.sourceConversationId ? (
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => openConversationFromMemory(memory.sourceConversationId!)}
                        >
                          查看来源会话
                        </button>
                      ) : (
                        <span className="muted small">来源会话已删除</span>
                      )}
                      <button
                        type="button"
                        className="danger small"
                        onClick={() => void deleteMemoryEntry(memory)}
                        disabled={deletingMemoryId !== null}
                      >
                        {deletingMemoryId === memory.memoryId ? "正在删除…" : "删除"}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>

              {nextMemoryLimit(memories.length, memoryTotal) !== null ? (
                <button
                  type="button"
                  className="secondary small full"
                  onClick={() => {
                    const limit = nextMemoryLimit(memories.length, memoryTotal);
                    if (limit !== null) void loadMemories({ limit });
                  }}
                  disabled={memoryLoading}
                >
                  {memoryLoading ? "正在加载…" : "加载更多记忆"}
                </button>
              ) : null}
            </section>
          </div>
        ) : view === "me" ? (
          <div className="workspace me-workspace">
            <section className="me-page" aria-label="我的">
              <div className="account-card">
                <PiBadge size="lg" online />
                <div className="account-copy">
                  <h2>Mira Cloud Pi</h2>
                  <p>账号：{subject || "已登录"}</p>
                  <p className="account-status">
                    <span className="online-dot" aria-hidden="true" /> 在线
                  </p>
                </div>
              </div>

              <div className="me-group">
                <h3>连接</h3>
                <div className="me-card">
                  <WebClipLinkRow />
                  <button type="button" className="me-row" onClick={openImView}>
                    <span className="me-row-icon" aria-hidden="true">
                      <IconLink />
                    </span>
                    <span className="me-row-body">
                      <span>IM 绑定</span>
                      <span className="me-row-sub">飞书 / QQ / 微信</span>
                    </span>
                    <span className="me-row-chevron" aria-hidden="true">
                      <IconChevronRight />
                    </span>
                  </button>
                </div>
              </div>

              <div className="me-group">
                <h3>模型</h3>
                <div className="me-card">
                  <button
                    type="button"
                    className="me-row"
                    onClick={() => openModelManager()}
                  >
                    <span className="me-row-icon" aria-hidden="true">
                      <IconSparkles />
                    </span>
                    <span className="me-row-body">
                      <span>模型管理</span>
                      <span className="me-row-sub">模型列表、默认模型与密钥配置</span>
                    </span>
                    <span className="me-row-chevron" aria-hidden="true">
                      <IconChevronRight />
                    </span>
                  </button>
                </div>
                {renderModelManager()}
              </div>

              <div className="me-group">
                <h3>通用</h3>
                <div className="me-card">
                  <button type="button" className="me-row danger-row" onClick={() => void logout()}>
                    <span className="me-row-icon" aria-hidden="true">
                      <IconLogout />
                    </span>
                    <span className="me-row-body">
                      <span>退出登录</span>
                      <span className="me-row-sub">退出当前 Mira 账号</span>
                    </span>
                    <span className="me-row-chevron" aria-hidden="true">
                      <IconChevronRight />
                    </span>
                  </button>
                </div>
              </div>

              <p className="version-line">Mira Cloud Pi · Web</p>
            </section>
          </div>
        ) : (
          <div className={`workspace${selectedId ? " has-selection" : ""}`}>
            <aside className="sidebar" aria-label="会话列表">
              <div className="mobile-home-hero">
                <p className="greeting">{greetingForNow()}</p>
                <h2 className="home-title">
                  今天想让 <span className="brand-word">Mira</span> 做什么？
                </h2>
                <p className="online-line">
                  <span className="online-dot" aria-hidden="true" /> 云端在线
                </p>
                <form
                  className="home-composer"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void startConversationFromHome();
                  }}
                >
                  <input
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    placeholder="和 Mira 说点什么…"
                    aria-label="和 Mira 说点什么"
                    maxLength={32_768}
                  />
                  <button type="submit" className="home-send" aria-label="新建会话" title="新建会话">
                    <IconArrowUp />
                  </button>
                </form>
                <div className="quick-chips" aria-label="快捷开始">
                  {["整理今天的消息", "设一个提醒", "回顾偏好"].map((label) => (
                    <button
                      key={label}
                      type="button"
                      className="quick-chip"
                      onClick={() => void startConversationFromHome(label)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="sidebar-top">
                <button type="button" className="primary" onClick={() => void createConversation()}>
                  新建会话
                </button>
                <button
                  type="button"
                  className="secondary small"
                  onClick={() => void loadFirstPage()}
                  disabled={listLoading}
                >
                  刷新
                </button>
              </div>

              <div className="sidebar-section-head">
                <h2>最近对话</h2>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => void loadFirstPage()}
                  disabled={listLoading}
                >
                  {listLoading ? "正在刷新…" : "刷新"}
                </button>
              </div>

              {listError ? <ErrorNotice info={listError} onRetry={() => void loadFirstPage()} /> : null}

              {listLoading && conversations.length === 0 ? <p className="muted small">正在加载会话…</p> : null}
              {!listLoading && conversations.length === 0 && !listError ? (
                <p className="muted small">还没有会话。新建一个会话开始提问。</p>
              ) : null}

              <ul className="conversation-list recent-list">
                {conversations.map((item) => (
                  <li key={item.conversationId}>
                    <button
                      type="button"
                      className={`conversation-item ${item.conversationId === selectedId ? "selected" : ""}`}
                      onClick={() => void openConversation(item.conversationId)}
                    >
                      <span className="conversation-icon" aria-hidden="true">
                        <IconChat />
                      </span>
                      <span className="conversation-item-body">
                        <span className="conversation-title">{item.title || "未命名会话"}</span>
                        <span className="conversation-subtitle">
                          {item.turnCount} 轮 · {relativeTime(item.updatedAt)}
                        </span>
                      </span>
                      <span className="conversation-item-aside" aria-hidden="true">
                        <IconChevronRight />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>

              {nextCursor ? (
                <button
                  type="button"
                  className="secondary small full"
                  onClick={() => void loadMoreConversations()}
                  disabled={listLoading}
                >
                  {listLoading ? "正在加载…" : "加载更多会话"}
                </button>
              ) : null}
            </aside>

            <section className="chat" aria-label="对话">
              {notice ? (
                <div className="notice notice-success" role="status">
                  <span>{notice}</span>
                  <button type="button" className="link-button" onClick={() => setNotice(null)}>
                    关闭
                  </button>
                </div>
              ) : null}
              {actionError ? <ErrorNotice info={actionError} /> : null}
              {modelsError ? <ErrorNotice info={modelsError} onRetry={() => void loadModels()} /> : null}

              {renderModelManager()}

              {!conversation ? (
                <div className="empty-chat">
                  <PiBadge size="lg" />
                  <h2>开始一段多轮对话</h2>
                  <p className="muted">
                    从左侧选择历史会话，或新建一个会话。多轮上下文由服务端组装，浏览器不会提交历史。
                  </p>
                  <button type="button" className="primary" onClick={() => void createConversation()}>
                    新建会话
                  </button>
                </div>
              ) : (
                <>
                  <div className="chat-header">
                    <button
                      type="button"
                      className="secondary small mobile-back"
                      onClick={goBackToList}
                      aria-label="返回会话列表"
                    >
                      <IconArrowLeft /> 返回
                    </button>
                    {renaming ? (
                      <form
                        className="rename-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void submitRename();
                        }}
                      >
                        <input
                          ref={renameInputRef}
                          value={renameValue}
                          onChange={(event) => setRenameValue(event.target.value)}
                          maxLength={80}
                          aria-label="会话标题"
                        />
                        <button type="submit" className="primary small">
                          保存
                        </button>
                        <button type="button" className="secondary small" onClick={() => setRenaming(false)}>
                          取消
                        </button>
                      </form>
                    ) : (
                      <>
                        <div className="chat-title-block">
                          <h2>{conversation.title || "未命名会话"}</h2>
                          {availableModels.length > 0 && !supportsVision ? (
                            <p className="muted small">当前模型不支持图片；插入图片已禁用，仍可插入文本类文件。</p>
                          ) : null}
                          <p className="muted small chat-meta">
                            {conversation.turnCount} 轮 · 更新于 {relativeTime(conversation.updatedAt)}
                          </p>
                        </div>
                        <div className="chat-actions">
                          <button
                            type="button"
                            className="secondary small"
                            onClick={() => {
                              setRenameValue(conversation.title);
                              setRenaming(true);
                            }}
                          >
                            重命名
                          </button>
                          <button type="button" className="danger small" onClick={requestDeleteConversation}>
                            删除
                          </button>
                        </div>
                      </>
                    )}
                  </div>

                  {deleteConfirmOpen ? (
                    <div className="notice notice-danger" role="alertdialog" aria-label="确认删除会话">
                      <div className="delete-confirm-body">
                        <strong>确认删除会话“{conversation.title || "未命名会话"}”？</strong>
                        <span>历史消息将一并删除。由该会话产生的记忆默认保留。</span>
                      </div>
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={deleteCascadeMemory}
                          onChange={(event) => setDeleteCascadeMemory(event.target.checked)}
                        />
                        同时删除由该会话产生的记忆（cascade=memory）
                      </label>
                      <div className="memory-footer">
                        <button
                          type="button"
                          className="danger small"
                          onClick={() => void performDeleteConversation()}
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          className="secondary small"
                          onClick={() => setDeleteConfirmOpen(false)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : null}

                  <div className="messages" aria-live="polite">
                    {messageCursor !== null ? (
                      <button
                        type="button"
                        className="secondary small load-older"
                        onClick={() => void loadOlderMessages()}
                        disabled={messagesLoading}
                      >
                        {messagesLoading ? "正在加载…" : "加载更早消息"}
                      </button>
                    ) : null}

                    {messagesError ? (
                      <ErrorNotice
                        info={messagesError}
                        onRetry={() => void openConversation(conversation.conversationId)}
                      />
                    ) : null}
                    {messagesLoading && messages.length === 0 ? (
                      <p className="muted small">正在加载消息…</p>
                    ) : null}

                    {messages.map((message) => (
                      <article key={message.messageId} className={`message message-${message.role}`}>
                        {message.role === "assistant" ? (
                          <div className="message-role">
                            <span className="assistant-avatar" aria-hidden="true">
                              π
                            </span>
                            <span>Mira</span>
                            {message.status !== "done" ? (
                              <span className={`status status-${message.status}`}>
                                {message.status === "cancelled"
                                  ? "已取消"
                                  : message.status === "error"
                                    ? "失败"
                                    : "生成中"}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <div className="message-role">你</div>
                        )}
                        {message.role === "assistant" && lastTurnTools?.runId === message.runId ? (
                          <ToolSteps steps={lastTurnTools.tools} />
                        ) : null}
                        {message.role === "user" && message.runId ? (
                          <AttachmentChips attachments={attachmentHistory[message.runId] ?? []} />
                        ) : null}
                        <div className="message-content">
                          {message.role === "assistant" ? (
                            message.content ? (
                              <MarkdownContent source={message.content} />
                            ) : message.status === "cancelled" ? (
                              "（已取消，尚未生成内容）"
                            ) : null
                          ) : (
                            message.content
                          )}
                        </div>
                        {message.role === "assistant" && message.attachments?.length ? (
                          <MessageFiles attachments={message.attachments} />
                        ) : null}
                        {message.role === "assistant" &&
                        message.runId &&
                        turnMetas[message.runId]?.turnIndex ? (
                          <p className="turn-meta">{turnMetaText(turnMetas[message.runId])}</p>
                        ) : null}
                      </article>
                    ))}

                    {!messagesLoading && messages.length === 0 && !activeTurn ? (
                      <p className="muted small">这个会话还没有已完成的问答。发送第一条消息开始。</p>
                    ) : null}

                    {activeTurn ? (
                      <>
                        <article className="message message-user">
                          <div className="message-role">你</div>
                          <AttachmentChips attachments={activeTurn.attachments} />
                          <div className="message-content">{activeTurn.userText}</div>
                        </article>
                        <article className="message message-assistant">
                          <div className="message-role">
                            <span className="assistant-avatar" aria-hidden="true">
                              π
                            </span>
                            <span>Mira</span>
                            <span className={`status status-${activeTurn.phase}`}>
                              {phaseLabel(activeTurn.phase)}
                            </span>
                          </div>
                          <ToolSteps steps={activeTurn.tools} />
                          {activeTurn.text ? (
                            <div className="message-content">
                              <MarkdownContent source={activeTurn.text} />
                            </div>
                          ) : (
                            <div className="typing" aria-label="等待首个字">
                              <span />
                              <span />
                              <span />
                            </div>
                          )}
                          {activeTurn.error ? <ErrorNotice info={activeTurn.error} /> : null}
                          {activeTurn.meta?.turnIndex ? (
                            <p className="turn-meta">{turnMetaText(activeTurn.meta)}</p>
                          ) : null}
                        </article>
                      </>
                    ) : null}
                  </div>

                  {pendingAttachments.length > 0 || attachmentError ? (
                    <div className="attachment-dock" aria-label="待发送附件">
                      {pendingAttachments.length > 0 ? (
                        <ul className="attachment-chips attachment-pending">
                          {pendingAttachments.map((attachment) => (
                            <li
                              key={attachment.localId}
                              className={`attachment-chip attachment-chip-${attachment.status}`}
                            >
                              {attachment.kind === "image" && attachment.previewUrl ? (
                                <AttachmentThumb src={attachment.previewUrl} alt={attachment.filename} />
                              ) : (
                                <span className="attachment-file-icon" aria-hidden="true">
                                  文件
                                </span>
                              )}
                              <span className="attachment-name" title={attachment.filename}>
                                {attachment.filename}
                              </span>
                              <span className="muted small">{formatFileSize(attachment.size)}</span>
                              {attachment.status === "uploading" ? (
                                <span className="attachment-progress" role="status">
                                  <span
                                    className="attachment-progress-bar"
                                    style={{ width: `${Math.round(attachment.progress * 100)}%` }}
                                  />
                                  <span className="attachment-progress-text">
                                    {Math.round(attachment.progress * 100)}%
                                  </span>
                                </span>
                              ) : attachment.status === "ready" ? (
                                <span className="muted small">已上传</span>
                              ) : (
                                <span className="attachment-error-text">
                                  {attachment.error?.title ?? "上传失败"}
                                </span>
                              )}
                              {attachment.status === "error" ? (
                                <button
                                  type="button"
                                  className="link-button"
                                  onClick={() => retryPendingAttachment(attachment.localId)}
                                >
                                  重试
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="link-button"
                                onClick={() => removePendingAttachment(attachment.localId)}
                              >
                                移除
                              </button>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      {attachmentError ? (
                        <div className="notice notice-invalid" role="alert">
                          <span>{attachmentError}</span>
                          <button type="button" className="link-button" onClick={() => setAttachmentError(null)}>
                            关闭
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  <form
                    className="composer"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void sendMessage();
                    }}
                  >
                    <textarea
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      placeholder="输入消息，Enter 发送，Shift+Enter 换行；用“图片”添加图片，用“文件”添加文本或办公文档"
                      rows={3}
                      maxLength={32_768}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          void sendMessage();
                        }
                      }}
                    />
                    <div className="composer-actions">
                      <label
                        className={`secondary attachment-trigger${insertDisabled || !supportsVision ? " is-disabled" : ""}`}
                        title={supportsVision ? "插入图片（打开相册或相机）" : "当前模型不支持图片"}
                      >
                        图片
                        <input
                          ref={fileInputRef}
                          type="file"
                          hidden
                          multiple
                          accept="image/*"
                          disabled={insertDisabled || !supportsVision}
                          onChange={(event) => handleAttachmentSelection(event.target.files)}
                        />
                      </label>
                      <label
                        className={`secondary attachment-trigger${insertDisabled ? " is-disabled" : ""}`}
                        title="插入文本或办公文档"
                      >
                        文件
                        <input
                          ref={documentInputRef}
                          type="file"
                          hidden
                          multiple
                          accept={attachmentAccept(false)}
                          disabled={insertDisabled}
                          onChange={(event) => handleAttachmentSelection(event.target.files)}
                        />
                      </label>
                      <div className="model-picker" ref={modelPickerRef}>
                        <button
                          ref={modelTriggerRef}
                          type="button"
                          className={`secondary attachment-trigger model-picker-trigger${modelMenuOpen ? " is-open" : ""}`}
                          aria-label="选择大模型"
                          aria-haspopup="listbox"
                          aria-expanded={modelMenuOpen}
                          aria-controls="model-picker-menu"
                          onClick={() => setModelMenuOpen((open) => !open)}
                        >
                          <span className="model-picker-label">大模型</span>
                          {switchingModel ? (
                            <span className="model-picker-current">· 切换中…</span>
                          ) : availableModels.length > 0 && selectedModelName ? (
                            <span className="model-picker-current" title={selectedModelName}>
                              · {selectedModelName}
                            </span>
                          ) : null}
                        </button>
                        {modelMenuOpen ? (
                          <div className="model-menu">
                            {modelSwitchDisabled ? (
                              <p className="model-menu-hint" role="status">
                                {switchingModel ? "切换中…" : "生成中，暂不可切换模型"}
                              </p>
                            ) : null}
                            <div
                              id="model-picker-menu"
                              className="model-menu-options"
                              role="listbox"
                              aria-label="选择大模型"
                            >
                              {availableModels.length > 0 ? (
                                <>
                                  {modelSelectValue &&
                                  !availableModels.some((model) => model.modelId === modelSelectValue) ? (
                                    <div
                                      className="model-menu-option is-unavailable"
                                      role="option"
                                      aria-selected="false"
                                      aria-disabled="true"
                                    >
                                      <span className="model-menu-option-name">
                                        不可用（{modelSelectValue}）
                                      </span>
                                    </div>
                                  ) : null}
                                  {availableModels.map((model) => {
                                    const selected = model.modelId === modelSelectValue;
                                    return (
                                      <button
                                        key={model.modelId}
                                        type="button"
                                        role="option"
                                        aria-selected={selected}
                                        className={`model-menu-option${selected ? " is-active" : ""}`}
                                        disabled={modelSwitchDisabled}
                                        onClick={() => {
                                          void changeModel(model.modelId);
                                          setModelMenuOpen(false);
                                        }}
                                      >
                                        <span className="model-menu-option-name">{modelLabel(model)}</span>
                                        <span className="model-menu-option-capability">
                                          {model.supportsVision ? "（支持图片）" : "（仅文本）"}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </>
                              ) : (
                                <p className="model-menu-empty muted small">
                                  {modelsLoading
                                    ? "正在加载模型列表…"
                                    : modelsError
                                      ? "模型列表加载失败，暂时使用默认模型进行纯文本对话。"
                                      : "服务端未启用多模型，将使用默认模型进行纯文本对话。"}
                                </p>
                              )}
                            </div>
                            <div className="model-menu-footer">
                              <button
                                type="button"
                                className="link-button"
                                onClick={() => {
                                  setModelMenuOpen(false);
                                  openModelManager();
                                }}
                              >
                                管理模型
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>
                      {cancellable ? (
                        <button
                          type="button"
                          className="danger cancel-button"
                          onClick={() => void cancelActiveTurn()}
                          disabled={activeTurn?.phase === "cancelling"}
                          aria-label="取消回答"
                        >
                          {activeTurn?.phase === "cancelling" ? "正在取消…" : "取消"}
                        </button>
                      ) : (
                        <button
                          type="submit"
                          className="primary send-button"
                          disabled={!canSend}
                          aria-label={sending ? "正在发送…" : "发送"}
                          title={sending ? "正在发送…" : "发送"}
                        >
                          {sending ? <span className="send-label">…</span> : <IconArrowUp />}
                        </button>
                      )}
                    </div>
                    <p className="composer-disclaimer">内容由 AI 生成，请核对重要信息</p>
                  </form>
                </>
              )}
            </section>
          </div>
        )}
      </main>

      <nav className="mobile-tabbar" aria-label="移动端主导航">
        <button
          type="button"
          className={`tab-item${activeTab === "chat" ? " is-active" : ""}`}
          aria-current={activeTab === "chat" ? "page" : undefined}
          onClick={() => {
            if (view === "chat" && selectedId) {
              goBackToList();
            } else {
              setView("chat");
              setDeleteConfirmOpen(false);
            }
          }}
        >
          <span className="tab-icon" aria-hidden="true">
            <IconChat />
          </span>
          <span>对话</span>
        </button>
        <button
          type="button"
          className={`tab-item${activeTab === "memory" ? " is-active" : ""}`}
          aria-current={activeTab === "memory" ? "page" : undefined}
          onClick={openMemoryView}
        >
          <span className="tab-icon" aria-hidden="true">
            <IconMemory />
          </span>
          <span>记忆</span>
        </button>
        <button
          type="button"
          className={`tab-item${activeTab === "schedules" ? " is-active" : ""}`}
          aria-current={activeTab === "schedules" ? "page" : undefined}
          onClick={() => {
            setView("schedules");
            setDeleteConfirmOpen(false);
          }}
        >
          <span className="tab-icon" aria-hidden="true">
            <IconTasks />
          </span>
          <span>任务</span>
        </button>
        <button
          type="button"
          className={`tab-item${activeTab === "me" ? " is-active" : ""}`}
          aria-current={activeTab === "me" ? "page" : undefined}
          onClick={openMeView}
        >
          <span className="tab-icon" aria-hidden="true">
            <IconMe />
          </span>
          <span>我的</span>
        </button>
      </nav>
    </div>
  );
}
