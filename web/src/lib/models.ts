import type { ConversationSummary, ModelInfo, ModelListPage } from "../api/types";

/**
 * Resolve the model shown for a conversation. An explicit conversation model
 * wins; otherwise the server default is used. An unknown id intentionally
 * resolves to `null` so the client never assumes capabilities (e.g. vision)
 * it cannot see in the server-provided metadata.
 */
export function currentModel(
  conversation: Pick<ConversationSummary, "modelId"> | null | undefined,
  page: ModelListPage | null | undefined,
): ModelInfo | null {
  if (!page) return null;
  const modelId = conversation?.modelId ?? page.defaultModelId;
  if (!modelId) return null;
  return page.models.find((model) => model.modelId === modelId) ?? null;
}

export function modelSupportsVision(model: ModelInfo | null | undefined): boolean {
  return model?.supportsVision === true;
}

export function modelLabel(model: ModelInfo | null | undefined): string {
  if (!model) return "默认模型";
  return model.name || model.modelId;
}
