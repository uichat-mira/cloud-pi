/**
 * Governed `memory_write` tool for conversation runs (AGT-117).
 *
 * The model may propose a long-term memory entry, but the account is bound by
 * the caller (the verified short-ticket `sub`), never by model input. The store
 * rejects credential-looking content and enforces the per-account cap, so this
 * tool is a thin, account-bound adapter — not a second memory implementation.
 */
import { Type } from "@earendil-works/pi-ai";

export const MEMORY_WRITE_TOOL_NAME = "memory_write";

function failure(message, code) {
  return {
    isError: true,
    content: [{ type: "text", text: `memory_write: ${message}` }],
    details: { error: code ?? "memory_write_failed" },
  };
}

/**
 * @param {{ memoryStore: object, accountId: string,
 *   sourceConversationId?: string|null, sourceMessageId?: string|null }} options
 */
export function createMemoryWriteTool({
  memoryStore,
  accountId,
  sourceConversationId = null,
  sourceMessageId = null,
} = {}) {
  if (!memoryStore || typeof memoryStore.create !== "function") {
    throw new TypeError("createMemoryWriteTool requires a memory store");
  }
  if (typeof accountId !== "string" || accountId.length === 0) {
    throw new TypeError("createMemoryWriteTool requires an accountId");
  }

  return {
    name: MEMORY_WRITE_TOOL_NAME,
    label: "Remember for later conversations",
    description:
      "Save one durable fact the user wants remembered across conversations. " +
      "Never store passwords, keys, tokens or third-party content.",
    promptSnippet: "Remember a durable user fact across conversations",
    parameters: Type.Object({
      content: Type.String({
        minLength: 1,
        maxLength: 2_000,
        description: "A concise fact about the user, e.g. dietary preference or project name.",
      }),
      tags: Type.Optional(
        Type.Array(Type.String({ maxLength: 64 }), {
          maxItems: 16,
          description: "Optional short keywords used for recall.",
        }),
      ),
    }),
    async execute(_toolCallId, { content, tags } = {}) {
      try {
        const entry = await memoryStore.create({
          accountId,
          content,
          tags,
          sourceConversationId,
          sourceMessageId,
        });
        return {
          content: [{ type: "text", text: `remembered ${entry.memoryId}` }],
          details: { memoryId: entry.memoryId, tags: entry.tags },
        };
      } catch (error) {
        return failure(error?.message ?? "could not store memory", error?.code);
      }
    },
  };
}
