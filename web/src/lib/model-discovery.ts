/** Registry ids are also valid path segments for the model management API. */
export const REGISTRY_MODEL_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,200}$/;

export const TOKEN_LIMIT_PRESETS = [
  { label: "128k", value: "131072" },
  { label: "256k", value: "262144" },
  { label: "1M", value: "1048576" },
];

/**
 * Derive a registry path id for a manually entered or discovered model id.
 * Model ids such as `vendor/model` are valid upstream names but not registry
 * path segments, so they are reduced to the allowed character set.
 */
export function registryModelIdFor(modelId: string): string {
  const trimmed = modelId.trim();
  if (REGISTRY_MODEL_ID_PATTERN.test(trimmed)) return trimmed;
  const slug = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 200);
  if (slug && slug !== "." && slug !== "..") return slug;
  return "model";
}

/** Pick a registry id that does not collide with an existing model entry. */
export function uniqueRegistryModelId(modelId: string, existingIds: Iterable<string>): string {
  const base = registryModelIdFor(modelId);
  const taken = new Set(existingIds);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 10_000; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, 200 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return base;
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
