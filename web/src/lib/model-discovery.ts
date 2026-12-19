/** Registry ids are also valid path segments for the model management API. */
export const REGISTRY_MODEL_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,200}$/;

/**
 * Selecting a discovered model fills an empty registry id when that id is
 * valid for the registry. Existing content is never overwritten.
 */
export function autofillModelId(currentModelId: string, selectedModelId: string): string | null {
  if (currentModelId.trim() !== "") return null;
  return REGISTRY_MODEL_ID_PATTERN.test(selectedModelId) ? selectedModelId : null;
}

export function modelDiscoveryNotice(result: {
  models: readonly unknown[];
  count: number;
  truncated: boolean;
}): string | null {
  if (result.models.length === 0) return "服务器未返回可用模型，可手动填写模型名称";
  if (result.truncated) return `模型较多，仅显示前 ${result.count} 项，可手动填写完整名称`;
  return null;
}
