/**
 * Public API of the Cloud Pi local management control plane (AGT-034).
 *
 * This module is a thin, versioned JSON HTTP facade. The Scheduler owns schedule
 * definitions, leases and triggers; the Research run store owns run records and
 * artifacts. Nothing here persists task state or reads/writes those JSON files.
 *
 * The only accepted listeners are the literal loopback addresses `127.0.0.1`
 * and `::1`. There is no token/account system and no public listener; Cloud Auth
 * delegation is a later, separately authorized card.
 *
 * Usage:
 *
 * ```js
 * import { createScheduler } from "./src/scheduler/index.mjs";
 * import { createManagementApi } from "./src/api/index.mjs";
 *
 * const scheduler = await createScheduler({ stateDir, researchDeps });
 * const api = createManagementApi({ scheduler, runsDir, host: "127.0.0.1", port: 8787 });
 * const address = await api.start(); // { host, family, port, url }
 * // ... console uses address.url + /v1/...
 * await api.stop(); // bounded drain, then force-close
 * ```
 */
export {
  API_CONTRACT_VERSION,
  API_ERROR,
  API_HTTP_STATUS,
  API_LIMITS,
  API_PREFIX,
  ApiError,
  DEFAULT_API_HOST,
  DEFAULT_API_PORT,
  LOOPBACK_HOSTS,
  apiErrorRecord,
  isApiErrorCode,
} from "./contracts.mjs";
export { formatListenAddress, normalizeApiHost, normalizeApiPort } from "./policy.mjs";
export { ASK_LIMITS, ASK_RUN_ID_PATTERN, createAskService, isValidAskRunId } from "./ask-service.mjs";
export {
  ASK_QUOTA_DEFAULTS,
  ASK_QUOTA_ERROR,
  ASK_QUOTA_STATE_FILE,
  AskQuotaError,
  createAskQuota,
} from "../ask/quota.mjs";
export { ASK_SSE_HEADERS, createAskStream, formatAskEvent, isTerminalAskEvent } from "./ask-stream.mjs";
export {
  CONVERSATION_LIMITS,
  createConversationService,
  deriveConversationTitle,
} from "./conversation-service.mjs";
export {
  MODEL_REGISTRY_DEFAULTS,
  MODEL_REGISTRY_ENV,
  MODEL_REGISTRY_ERROR,
  MODEL_REGISTRY_STATE_FILE,
  MODEL_ID_PATTERN,
  ModelRegistryError,
  SUPPORTED_MODEL_APIS,
  createModelRegistry,
  readModelRegistryDocument,
  resolveModelRegistryStateFile,
} from "../models/registry.mjs";
export {
  CONVERSATION_SERVICE_ID,
  CONVERSATION_SCOPE,
  createInstanceTicketAuthenticator,
  isInstanceTicketBearer,
  loadConversationAuthConfig,
} from "./instance-auth.mjs";
export { createAccountScheduleService } from "../scheduler/account-service.mjs";
export { createApiController } from "./controller.mjs";
export { createApiRouter, mapApiError } from "./router.mjs";
export { toDeliveryView, toReportView, toRunView, toScheduleView, toSourceView, toTriggerView } from "./views.mjs";
export { createManagementApi } from "./server.mjs";
export {
  ATTACHMENT_ID_PATTERN,
  ATTACHMENT_KIND,
  ATTACHMENT_LIMITS,
  attachmentKindFor,
  createAttachmentStore,
  isValidAttachmentId,
  renderTextAttachments,
} from "../conversation/attachments.mjs";
export {
  OFFICE_ERROR,
  OFFICE_FORMAT,
  OFFICE_LIMITS,
  OFFICE_TOOL_NAMES,
  createOfficeTools,
  extractOfficeDocument,
  validateOfficeDocument,
} from "../office/index.mjs";
export {
  CONVERSATION_DEFAULTS,
  ConversationStoreError,
  createConversationStore,
  isValidConversationId,
  isValidMessageId,
} from "../conversation/store.mjs";
export {
  MEMORY_DEFAULTS,
  MemoryStoreError,
  createMemoryStore,
  isValidMemoryId,
} from "../memory/store.mjs";
export {
  CONVERSATION_CAPABILITIES,
  CONVERSATION_ENDPOINT_PATH,
  CONVERSATION_RESOURCE_PATH,
  buildConversationServiceDeclaration,
} from "../mira/conversation.mjs";
export { MCP_RESOURCE_METADATA_PATH, MCP_RESOURCE_PATH, createMcpService } from "../mcp/server.mjs";
export { MCP_PROTOCOL_VERSION, MCP_SCOPE, MCP_SERVICE_ID, loadMcpConfig } from "../mcp/config.mjs";
export {
  MCP_CAPABILITIES,
  MCP_TOOL_DEFINITIONS,
  MCP_TOOL_GOVERNANCE,
  MCP_TOOL_NAMES,
  buildMcpServiceDeclaration,
} from "../mcp/declaration.mjs";
