/**
 * Server-side multi-model registry (AGT-126).
 *
 * The registry is a thin layer over the native pi-ai `createModels()` /
 * `createProvider()` / `setProvider()` / `getModel()` collection. It does not
 * define a second provider abstraction: entries are provider/model declarations
 * that pi-ai validates, and their context/output/vision metadata is read back
 * from the pi-ai model. Only this module holds credentials; `listPublic()` is
 * the sole serializable view and it never contains a key, key env name or
 * provider address.
 *
 * Configuration comes exclusively from the host:
 *
 *   CLOUD_PI_MODELS       JSON array or {"models":[...],"defaultModelId":"..."}
 *   CLOUD_PI_MODELS_FILE  path to that same JSON document
 *
 * When neither is set, a single entry is synthesized from the legacy
 * `CLOUD_PI_MODEL_*` variables so existing deployments keep working. Secrets
 * may be inline (`apiKey`) in a server-only file or referenced from the
 * environment (`apiKeyEnv`).
 */
import { readFileSync } from "node:fs";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { CONFIG_KEYS, ConfigError, DEFAULT_LIMITS } from "../config.mjs";
import { OPENAI_COMPATIBLE_COMPAT } from "./compat.mjs";

export const MODEL_REGISTRY_ENV = Object.freeze({
  models: "CLOUD_PI_MODELS",
  file: "CLOUD_PI_MODELS_FILE",
});

export const MODEL_REGISTRY_DEFAULTS = Object.freeze({
  contextWindow: DEFAULT_LIMITS.contextWindow,
  maxOutputTokens: DEFAULT_LIMITS.maxOutputTokens,
  supportsVision: false,
});

/** Only APIs this runtime has actually implemented and verified. */
export const SUPPORTED_MODEL_APIS = Object.freeze(["openai-completions"]);

const BOUNDS = Object.freeze({
  contextWindow: { min: 1_024, max: 10_000_000 },
  maxOutputTokens: { min: 1, max: 1_000_000 },
});

/** Machine-readable registry failures; messages never contain secret values. */
export const MODEL_REGISTRY_ERROR = Object.freeze({
  UNKNOWN_MODEL: "unknown_model",
  MODEL_DISABLED: "model_disabled",
});

export class ModelRegistryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ModelRegistryError";
    this.code = code;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function present(value) {
  return typeof value === "string" ? value.trim() : "";
}

function parseBaseUrl(raw, field, fields) {
  const value = present(raw);
  if (!value) {
    fields.push(field);
    return undefined;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    fields.push(field);
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    fields.push(field);
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) {
    fields.push(field);
    return undefined;
  }
  return value.replace(/\/+$/, "");
}

function parseInteger(raw, fallback, { field, min, max }, fields) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isInteger(value) || value < min || value > max) {
    fields.push(field);
    return undefined;
  }
  return value;
}

function parseBoolean(raw, field, fields, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "boolean") {
    fields.push(field);
    return fallback;
  }
  return raw;
}

function parseJson(raw, source) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ConfigError([source], `${source} must be valid JSON`);
  }
}

function normalizeDocument(parsed, source) {
  if (Array.isArray(parsed)) return { models: parsed, defaultModelId: undefined };
  if (isObject(parsed) && Array.isArray(parsed.models)) {
    return { models: parsed.models, defaultModelId: parsed.defaultModelId };
  }
  throw new ConfigError([source], `${source} must be a JSON array or an object with a models array`);
}

function legacyDocument(env) {
  const baseUrl = present(env[CONFIG_KEYS.baseUrl]);
  const apiKey = present(env[CONFIG_KEYS.apiKey]);
  const modelId = present(env[CONFIG_KEYS.modelId]);
  if (!baseUrl || !apiKey || !modelId) {
    return { models: [], defaultModelId: null, source: "legacy" };
  }
  return {
    source: "legacy",
    defaultModelId: modelId,
    models: [
      {
        id: modelId,
        name: modelId,
        provider: present(env[CONFIG_KEYS.providerId]) || DEFAULT_LIMITS.providerId,
        modelId,
        api: present(env[CONFIG_KEYS.api]) || DEFAULT_LIMITS.api,
        baseUrl,
        apiKey,
        contextWindow: present(env[CONFIG_KEYS.contextWindow]) || undefined,
        maxOutputTokens: present(env[CONFIG_KEYS.maxOutputTokens]) || undefined,
        enabled: true,
        default: true,
      },
    ],
  };
}

/**
 * Read the raw registry document from the environment or a server-only file.
 * Throws `ConfigError` (field names only) when an explicitly configured source
 * is unreadable or malformed.
 */
export function readModelRegistryDocument(env = process.env) {
  const inline = present(env[MODEL_REGISTRY_ENV.models]);
  if (inline) {
    return {
      source: MODEL_REGISTRY_ENV.models,
      ...normalizeDocument(parseJson(inline, MODEL_REGISTRY_ENV.models), MODEL_REGISTRY_ENV.models),
    };
  }
  const file = present(env[MODEL_REGISTRY_ENV.file]);
  if (file) {
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      throw new ConfigError([MODEL_REGISTRY_ENV.file], `${MODEL_REGISTRY_ENV.file} must be a readable JSON file`);
    }
    return {
      source: MODEL_REGISTRY_ENV.file,
      ...normalizeDocument(parseJson(raw, MODEL_REGISTRY_ENV.file), MODEL_REGISTRY_ENV.file),
    };
  }
  return legacyDocument(env);
}

function normalizeEntry(raw, index, env, fields) {
  const where = `models[${index}]`;
  if (!isObject(raw)) {
    fields.push(where);
    return null;
  }

  const provider = present(raw.provider);
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(provider)) fields.push(`${where}.provider`);

  const modelId = present(raw.modelId);
  if (!modelId || modelId.length > 200) fields.push(`${where}.modelId`);

  const id = present(raw.id) || modelId;
  if (!id || id.length > 200) fields.push(`${where}.id`);

  const name = present(raw.name) || modelId || id;
  if (name.length > 200) fields.push(`${where}.name`);

  const api = present(raw.api) || DEFAULT_LIMITS.api;
  if (!SUPPORTED_MODEL_APIS.includes(api)) fields.push(`${where}.api`);

  const baseUrl = parseBaseUrl(raw.baseUrl, `${where}.baseUrl`, fields);
  const enabled = parseBoolean(raw.enabled, `${where}.enabled`, fields, true);
  const supportsVision = parseBoolean(
    raw.supportsVision,
    `${where}.supportsVision`,
    fields,
    MODEL_REGISTRY_DEFAULTS.supportsVision,
  );
  const contextWindow = parseInteger(
    raw.contextWindow,
    MODEL_REGISTRY_DEFAULTS.contextWindow,
    { field: `${where}.contextWindow`, ...BOUNDS.contextWindow },
    fields,
  );
  const maxOutputTokens = parseInteger(
    raw.maxOutputTokens,
    MODEL_REGISTRY_DEFAULTS.maxOutputTokens,
    { field: `${where}.maxOutputTokens`, ...BOUNDS.maxOutputTokens },
    fields,
  );
  if (contextWindow && maxOutputTokens && maxOutputTokens > contextWindow) {
    fields.push(`${where}.maxOutputTokens`);
  }

  let apiKey;
  if (raw.apiKey !== undefined && raw.apiKey !== null) {
    apiKey = present(raw.apiKey) || undefined;
    if (!apiKey) fields.push(`${where}.apiKey`);
  }
  let apiKeyEnv;
  if (!apiKey && raw.apiKeyEnv !== undefined && raw.apiKeyEnv !== null) {
    apiKeyEnv = present(raw.apiKeyEnv);
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(apiKeyEnv)) {
      fields.push(`${where}.apiKeyEnv`);
    } else {
      apiKey = present(env[apiKeyEnv]) || undefined;
      if (enabled && !apiKey) fields.push(`${where}.apiKeyEnv`);
    }
  } else if (enabled && !apiKey) {
    fields.push(`${where}.apiKey`);
  }

  return {
    index,
    id,
    name,
    provider,
    modelId,
    api,
    baseUrl,
    enabled,
    supportsVision,
    contextWindow,
    maxOutputTokens,
    apiKey,
    apiKeyEnv,
    default: raw.default === true,
  };
}

function groupEntries(entries, fields) {
  const groups = new Map();
  for (const entry of entries) {
    if (!entry) continue;
    let group = groups.get(entry.provider);
    if (!group) {
      group = { provider: entry.provider, baseUrl: entry.baseUrl, api: entry.api, entries: [], keys: new Set() };
      groups.set(entry.provider, group);
    }
    if (group.baseUrl !== entry.baseUrl) {
      fields.push(`models[${entry.index}].baseUrl`);
    }
    if (group.api !== entry.api) {
      fields.push(`models[${entry.index}].api`);
    }
    if (entry.enabled && entry.apiKey) group.keys.add(entry.apiKey);
    group.entries.push(entry);
  }
  for (const group of groups.values()) {
    if (group.keys.size > 1) {
      fields.push(`provider:${group.provider}`);
    }
    group.key = group.keys.size === 1 ? [...group.keys][0] : undefined;
  }
  return groups;
}

function publicInfo(entry, defaultModelId) {
  return {
    modelId: entry.id,
    name: entry.name,
    provider: entry.provider,
    supportsVision: entry.supportsVision,
    contextWindow: entry.contextWindow,
    maxOutputTokens: entry.maxOutputTokens,
    enabled: entry.enabled,
    default: entry.id === defaultModelId,
  };
}

function modelDefinition(entry) {
  return {
    id: entry.modelId,
    name: entry.name,
    api: entry.api,
    provider: entry.provider,
    baseUrl: entry.baseUrl,
    input: entry.supportsVision ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxOutputTokens,
    compat: { ...OPENAI_COMPATIBLE_COMPAT },
  };
}

/**
 * Build the registry from an environment or an explicit document.
 *
 * @param {{ env?: Record<string,string|undefined>, document?: object }} [options]
 */
export function createModelRegistry({ env = process.env, document } = {}) {
  const registryDocument = document ?? readModelRegistryDocument(env);
  const fields = [];
  const entries = (registryDocument.models ?? []).map((raw, index) => normalizeEntry(raw, index, env, fields));
  if (fields.length > 0) {
    throw new ConfigError(
      [...new Set(fields)],
      `Invalid Cloud Pi model registry configuration: ${[...new Set(fields)].join(", ")}`,
    );
  }

  const byId = new Map();
  for (const entry of entries) {
    if (!entry) continue;
    if (byId.has(entry.id)) fields.push(`models[${entry.index}].id`);
    else byId.set(entry.id, entry);
  }
  if (fields.length > 0) {
    throw new ConfigError(
      [...new Set(fields)],
      `Invalid Cloud Pi model registry configuration: duplicate modelId ${[...new Set(fields)].join(", ")}`,
    );
  }

  const groups = groupEntries(entries, fields);
  if (fields.length > 0) {
    throw new ConfigError(
      [...new Set(fields)],
      `Invalid Cloud Pi model registry configuration: ${[...new Set(fields)].join(", ")}`,
    );
  }

  const declaredDefault = present(registryDocument.defaultModelId);
  let defaultModelId = declaredDefault || null;
  if (declaredDefault) {
    const entry = byId.get(declaredDefault);
    if (!entry || !entry.enabled) {
      throw new ConfigError(
        ["defaultModelId"],
        "Invalid Cloud Pi model registry configuration: defaultModelId must name an enabled model",
      );
    }
  } else {
    const flagged = entries.filter((entry) => entry?.default);
    if (flagged.length > 1) {
      throw new ConfigError(
        ["models.default"],
        "Invalid Cloud Pi model registry configuration: at most one model may set default:true",
      );
    }
    if (flagged.length === 1) {
      if (!flagged[0].enabled) {
        throw new ConfigError(
          ["models.default"],
          "Invalid Cloud Pi model registry configuration: the default model must be enabled",
        );
      }
      defaultModelId = flagged[0].id;
    } else {
      defaultModelId = entries.find((entry) => entry?.enabled)?.id ?? null;
    }
  }

  // Build the native pi-ai collection and read metadata back from it, so the
  // registry is genuinely backed by pi-ai rather than a parallel table.
  const models = createModels();
  for (const group of groups.values()) {
    const enabled = group.entries.filter((entry) => entry.enabled);
    if (enabled.length === 0) continue;
    if (!group.key) {
      throw new ConfigError(
        [`provider:${group.provider}`],
        "Invalid Cloud Pi model registry configuration: enabled models require an API key",
      );
    }
    const apiKey = group.key;
    const provider = createProvider({
      id: group.provider,
      name: group.provider,
      baseUrl: group.baseUrl,
      auth: {
        apiKey: {
          name: `${group.provider} API key`,
          resolve: async () => ({ auth: { apiKey }, source: "server_config" }),
        },
      },
      models: enabled.map(modelDefinition),
      api: openAICompletionsApi(),
    });
    models.setProvider(provider);
    for (const entry of enabled) {
      const model = models.getModel(group.provider, entry.modelId);
      if (!model) {
        throw new ConfigError(
          [`models[${entry.index}].modelId`],
          `Invalid Cloud Pi model registry configuration: pi-ai did not expose ${group.provider}/${entry.modelId}`,
        );
      }
      entry.contextWindow = model.contextWindow;
      entry.maxOutputTokens = model.maxTokens;
      entry.supportsVision = model.input.includes("image");
    }
  }

  function describeEntry(entry) {
    const group = groups.get(entry.provider);
    return {
      id: entry.id,
      name: entry.name,
      provider: entry.provider,
      providerId: entry.provider,
      modelId: entry.modelId,
      api: entry.api,
      baseUrl: group?.baseUrl ?? entry.baseUrl,
      apiKey: group?.key,
      contextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      supportsVision: entry.supportsVision,
    };
  }

  return Object.freeze({
    source: registryDocument.source ?? "document",
    defaultModelId,
    /** Public, serializable model metadata. Never contains keys or addresses. */
    listPublic() {
      return entries
        .filter((entry) => entry?.enabled)
        .map((entry) => publicInfo(entry, defaultModelId));
    },
    getModelInfo(modelId) {
      const entry = byId.get(modelId);
      return entry ? publicInfo(entry, defaultModelId) : undefined;
    },
    /**
     * Resolve a selected model to its internal descriptor. Throws a classified
     * `ModelRegistryError`; callers map it to 400 (unknown) or 403 (disabled).
     */
    resolve(modelId) {
      const entry = byId.get(modelId);
      if (!entry) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.UNKNOWN_MODEL, "model is not registered");
      }
      if (!entry.enabled) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.MODEL_DISABLED, "model is not enabled");
      }
      return describeEntry(entry);
    },
    describe() {
      return {
        source: registryDocument.source ?? "document",
        modelCount: entries.filter((entry) => entry?.enabled).length,
        defaultModelId,
      };
    },
  });
}
