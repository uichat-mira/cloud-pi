/**
 * Conversation service declaration shared by the public manifest and the
 * instance-ticket authenticator (AGT-117).
 *
 * One service (`conversation`) covers conversations and memory under the single
 * resource `<origin>/v1`. The MCP `ask` service keeps its own `serviceId` and
 * `<origin>/mcp` resource, so the two credential audiences never overlap.
 */

export const CONVERSATION_SERVICE_ID = "conversation";
export const CONVERSATION_SCOPE = "conversation";
export const CONVERSATION_RESOURCE_PATH = "/v1";
export const CONVERSATION_ENDPOINT_PATH = "/v1/conversations";

export const CONVERSATION_CAPABILITIES = Object.freeze([
  Object.freeze({
    id: "conversation",
    title: "多轮对话与长期记忆",
    description: "按账号隔离的多轮会话、历史读取、删除与跨会话长期记忆。",
    endpoints: Object.freeze([
      Object.freeze({ method: "GET", path: "/v1/models" }),
      Object.freeze({ method: "GET", path: "/v1/conversations" }),
      Object.freeze({ method: "POST", path: "/v1/conversations" }),
      Object.freeze({ method: "GET", path: "/v1/conversations/:conversationId/messages" }),
      Object.freeze({ method: "POST", path: "/v1/conversations/:conversationId/messages" }),
      Object.freeze({ method: "GET", path: "/v1/memory" }),
      Object.freeze({ method: "DELETE", path: "/v1/memory/:memoryId" }),
    ]),
  }),
]);

/**
 * The service declaration fragment inlined under `services[]` in the public
 * application manifest.
 */
export function buildConversationServiceDeclaration({ publicOrigin = "https://pi.6260381.xyz" } = {}) {
  return Object.freeze({
    serviceId: CONVERSATION_SERVICE_ID,
    name: "对话服务",
    description: "Mira Cloud Pi 多轮对话与跨会话长期记忆（手机 Pi 专属入口）",
    type: "http",
    protocol: Object.freeze({
      name: "http",
      version: "1",
      endpoint: `${publicOrigin}${CONVERSATION_ENDPOINT_PATH}`,
    }),
    resource: `${publicOrigin}${CONVERSATION_RESOURCE_PATH}`,
    scopes: Object.freeze([CONVERSATION_SCOPE]),
    targets: Object.freeze(["mobile"]),
    capabilities: CONVERSATION_CAPABILITIES,
    extensions: Object.freeze({ sse: "/v1/ask/:runId/events" }),
  });
}
