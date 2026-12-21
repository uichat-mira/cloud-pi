export interface ConversationSummary {
  conversationId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  lastRunId: string | null;
  modelId: string | null;
}

export interface ModelInfo {
  modelId: string;
  name: string;
  provider: string;
  supportsVision: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  enabled: boolean;
  default: boolean;
}

export interface ModelListPage {
  models: ModelInfo[];
  defaultModelId: string | null;
}

export interface AdminModelInfo {
  id: string;
  name: string;
  provider: string;
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  enabled: boolean;
  isDefault: boolean;
  hasApiKey: boolean;
}

export interface AdminModelListPage {
  models: AdminModelInfo[];
  defaultModelId: string | null;
}

export interface AdminModelResponse {
  model: AdminModelInfo;
}

export interface ModelCreateInput {
  id: string;
  name?: string;
  provider?: string;
  modelId?: string;
  baseUrl: string;
  apiKey: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  enabled?: boolean;
  default?: boolean;
}

export interface ModelUpdateInput {
  name?: string;
  provider?: string;
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  enabled?: boolean;
  default?: boolean;
}

export interface ModelDiscoverInput {
  baseUrl?: string;
  apiKey?: string;
  id?: string;
}

export interface DiscoveredModel {
  id: string;
  ownedBy?: string | null;
}

export interface ModelDiscoverResult {
  models: DiscoveredModel[];
  count: number;
  truncated: boolean;
}

export type AttachmentKind = "image" | "text" | "office";

export interface AttachmentView {
  attachmentId: string;
  mimeType: string;
  kind: AttachmentKind;
  size: number;
  sha256: string;
  filename: string | null;
  createdAt: string;
}

export interface MessageAttachmentView extends AttachmentView {
  downloadUrl: string;
}

export interface ConversationListPage {
  conversations: ConversationSummary[];
  nextCursor: string | null;
}

export type MessageRole = "user" | "assistant";
export type MessageStatus = "done" | "cancelled" | "error" | "running";

export interface ConversationMessage {
  messageId: string;
  role: MessageRole;
  content: string;
  createdAt: string;
  runId: string | null;
  status: MessageStatus;
  attachmentIds?: string[];
  attachments?: MessageAttachmentView[];
}

export interface MessageListPage {
  messages: ConversationMessage[];
  nextCursor: number | null;
}

export interface MemoryEntry {
  memoryId: string;
  content: string;
  tags: string[];
  sourceConversationId: string | null;
  sourceMessageId: string | null;
  createdAt: string;
  lastUsedAt: string;
}

export interface MemoryListPage {
  memory: MemoryEntry[];
  count: number;
  total: number;
}

export interface AppendMessageResult {
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  runId: string;
  status: string;
  eventsUrl: string;
  createdAt: string;
  attachmentIds?: string[];
  truncatedAttachmentIds?: string[];
}

export interface RunView {
  runId: string;
  status: "running" | "done" | "error" | "cancelled";
  answer: string;
  finishReason: string | null;
  usage: {
    inputTokens: number;
    outputTokens: number;
    usageSource: "provider" | "estimated";
  } | null;
  createdAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  lastEventSeq: number;
  cancelledBy?: string;
}

export interface SessionView {
  subject: string;
  [key: string]: unknown;
}

export interface ImBindingView {
  platform: string;
  label?: string;
  bindingId: string | null;
  status: "bound" | "unbound" | "invalid";
  externalUserIdMasked: string | null;
  boundAt: string | null;
  lastActiveAt: string | null;
  conversationId: string | null;
  error?: string;
}

export interface ImBindingsView {
  platforms: ImBindingView[];
  supported: string[];
  deferred: string[];
  qrPlatforms: string[];
  transport?: "native" | "octop";
  qr?: { configured: boolean; transport: string };
  sidecar?: { configured: boolean; transport?: string };
  feishu?: {
    configured: boolean;
    appIdMasked: string | null;
    registrationAvailable: boolean;
    requiredEnv: string[];
  };
  bindingPage: string | null;
  feishuAppLink: string | null;
}

export type ImQrStatus = "pending" | "scanned" | "success" | "expired" | "failed";

export interface ImQrBindView {
  platform: string;
  label?: string;
  taskId: string;
  status: ImQrStatus;
  qrcodeUrl: string | null;
  qrcodeImageUrl: string | null;
  createdAt: string;
  expiresAt: string;
  scannedAt: string | null;
  error?: string;
  errorSummary?: string;
  binding?: ImBindingView | null;
}

export type ImFeishuQrStatus = "pending" | "qr_ready" | "polling" | "success" | "expired" | "failed";

export interface ImFeishuQrView {
  platform: "feishu";
  registrationId: string;
  status: ImFeishuQrStatus;
  qrcodeUrl: string | null;
  expiresAt: string;
  createdAt: string;
  remainingMs: number;
  pollIntervalMs?: number;
  error?: string;
}

export interface ImBindTokenView {
  platform: string;
  token: string;
  expiresAt: string;
  command: string;
  appLink: string | null;
  bindingPage: string | null;
  instructions: string[];
}

export interface AskEventMeta {
  v?: number;
  runId?: string;
  model?: string;
  maxOutputTokens?: number;
  startedAt?: string;
  conversationId?: string;
  turnIndex?: number;
  contextTurns?: number;
  trimmed?: boolean;
  memoryIdsUsed?: string[];
  attachmentIds?: string[];
  truncatedAttachmentIds?: string[];
}

export interface AskUsage {
  inputTokens?: number;
  outputTokens?: number;
  usageSource?: "provider" | "estimated";
}

export interface AskMetaEvent {
  type: "meta";
  seq: number;
  meta: AskEventMeta;
}

export interface AskDeltaEvent {
  type: "delta";
  seq: number;
  text: string;
}

export type AskToolPhase = "started" | "finished";

export interface AskToolEvent {
  type: "tool";
  seq: number;
  phase: AskToolPhase;
  name: string;
  summary: string | null;
  durationMs?: number;
  ok?: boolean;
  cancelled?: boolean;
}

export interface AskDoneEvent {
  type: "done";
  seq: number;
  finishReason: string | null;
  usage: AskUsage | null;
  durationMs?: number;
}

export type AskErrorCode =
  | "INVALID_REQUEST"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "BUDGET_EXCEEDED"
  | "TIMEOUT"
  | "TOOL_BUDGET_EXHAUSTED"
  | "UPSTREAM_FAILED"
  | "CANCELLED"
  | "EVENTS_EXPIRED";

export interface AskErrorEvent {
  type: "error";
  seq: number;
  code: AskErrorCode | string;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}

export type AskEvent = AskMetaEvent | AskDeltaEvent | AskToolEvent | AskDoneEvent | AskErrorEvent;

export type TurnPhase = "streaming" | "done" | "cancelled" | "error";

export interface ToolStepView {
  key: string;
  seq: number;
  phase: AskToolPhase;
  name: string;
  summary: string | null;
  durationMs: number | null;
  ok: boolean | null;
  cancelled: boolean;
}

export interface TurnSnapshot {
  lastSeq: number;
  text: string;
  phase: TurnPhase;
  meta: AskEventMeta | null;
  error: AskErrorEvent | null;
  finishReason: string | null;
  tools: ToolStepView[];
}

export type ScheduleKind = "once" | "recurring";
export type ScheduleStatus = "active" | "paused" | "completed";

export interface ScheduleRequestView {
  topic: string;
  goal: string;
  timeRange: string;
  limits: Record<string, number>;
}

export interface ScheduleTriggerView {
  dedupeKey: string | null;
  scheduledFor: string | null;
  runId: string | null;
  status: string | null;
  researchStatus: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  error: { code: string; message: string; at: string | null } | null;
}

export interface ScheduleLastRunView {
  dedupeKey: string | null;
  scheduledFor: string | null;
  runId: string | null;
  status: string | null;
  researchStatus: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  error: { code: string; message: string; at: string | null } | null;
}

export interface ScheduleStatsView {
  triggers: number;
  succeeded: number;
  partial: number;
  failed: number;
  cancelled: number;
  timeout: number;
  interrupted: number;
  missed: number;
  duplicatesSkipped: number;
}

export interface ScheduleView {
  scheduleId: string;
  name: string;
  kind: ScheduleKind;
  timezone: string;
  cron: string | null;
  onceAt: string | null;
  onceAtUtc: string | null;
  request: ScheduleRequestView;
  deliveryTargets: Array<{ type: string; id: string; label?: string }>;
  status: ScheduleStatus;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
  completedAt: string | null;
  lastRun: ScheduleLastRunView | null;
  stats: ScheduleStatsView;
  failureStreak: number;
  autoPauseReason: string | null;
  autoPausedAt: string | null;
  triggerCount: number;
  recentTriggers?: ScheduleTriggerView[];
}

export interface ScheduleListPage {
  schedules: ScheduleView[];
  count: number;
}

export interface ScheduleResponse {
  schedule: ScheduleView;
}

export interface ScheduleRunNowResponse {
  scheduleId: string;
  trigger: ScheduleTriggerView;
  schedule: ScheduleView;
}

export interface ScheduleCreateInput {
  name?: string;
  kind: ScheduleKind;
  timezone: string;
  cron?: string;
  at?: string;
  request: { topic: string; goal?: string; timeRange?: string; limits?: Record<string, number> };
}
