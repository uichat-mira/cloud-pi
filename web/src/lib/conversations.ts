import type { ConversationMessage, ConversationSummary } from "../api/types";

function updatedAtMs(conversation: ConversationSummary): number {
  const parsed = Date.parse(conversation.updatedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * `updatedAt` descending, with the same conversation-id tie-break as the
 * server store so a client-side merge cannot reorder stable pages.
 */
export function sortConversations(
  conversations: readonly ConversationSummary[],
): ConversationSummary[] {
  return [...conversations].sort((left, right) => {
    const delta = updatedAtMs(right) - updatedAtMs(left);
    if (delta !== 0) return delta;
    if (left.conversationId === right.conversationId) return 0;
    return left.conversationId < right.conversationId ? 1 : -1;
  });
}

/**
 * Merge one `GET /v1/conversations` page into already loaded pages. The server
 * remains the source of truth: a repeated id replaces the older projection.
 */
export function mergeConversationPage(
  existing: readonly ConversationSummary[],
  page: readonly ConversationSummary[],
): ConversationSummary[] {
  const byId = new Map<string, ConversationSummary>();
  for (const conversation of existing) byId.set(conversation.conversationId, conversation);
  for (const conversation of page) byId.set(conversation.conversationId, conversation);
  return sortConversations([...byId.values()]);
}

export function removeConversation(
  conversations: readonly ConversationSummary[],
  conversationId: string,
): ConversationSummary[] {
  return conversations.filter((conversation) => conversation.conversationId !== conversationId);
}

export function upsertConversation(
  conversations: readonly ConversationSummary[],
  conversation: ConversationSummary,
): ConversationSummary[] {
  return mergeConversationPage(conversations, [conversation]);
}

/**
 * Never project an in-flight assistant message (or the user message of the
 * same run) as history. The server contract exposes running turns only through
 * SSE; a client that reloads mid-run must not freeze a half answer into the
 * visible transcript.
 */
export function terminalMessages(
  messages: readonly ConversationMessage[],
): ConversationMessage[] {
  const runningRunIds = new Set(
    messages
      .filter((message) => message.role === "assistant" && message.status === "running" && message.runId)
      .map((message) => message.runId as string),
  );
  return messages.filter((message) => {
    if (message.role === "assistant" && message.status === "running") return false;
    return !(message.runId !== null && runningRunIds.has(message.runId));
  });
}

/**
 * Older pages are prepended. A duplicate message id from a page boundary keeps
 * the first (newer page) copy instead of rendering it twice.
 */
export function mergeOlderMessages(
  older: readonly ConversationMessage[],
  newer: readonly ConversationMessage[],
): ConversationMessage[] {
  const seen = new Set<string>();
  const merged: ConversationMessage[] = [];
  for (const message of [...older, ...newer]) {
    if (seen.has(message.messageId)) continue;
    seen.add(message.messageId);
    merged.push(message);
  }
  return merged;
}
