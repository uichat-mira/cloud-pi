/**
 * Server-side multi-model registry (AGT-126, AGT-135).
 *
 * The registry is a thin layer over the native pi-ai `createModels()` /
 * `createProvider()` / `setProvider()` / `getModel()` collection. It does not
 * define a second provider abstraction: entries are provider/model declarations
 * that pi-ai validates, and their context/output/vision metadata is read back
 * from the pi-ai model. Only this module holds credentials; `listPublic()` and
 * `listAdmin()` are the sole serializable views and they never contain a key,
 * key env name or provider address.
 *
 * Configuration priority at startup:
 *
 *   <stateDir>/models.json      (written atomically with mode 0600 by the admin API)
 *   CLOUD_PI_MODELS_FILE        path to the same JSON document
 *   CLOUD_PI_MODELS             inline JSON (compatibility)
 *   legacy CLOUD_PI_MODEL_*     single-model environment variables
 *
 * A present but unreadable/invalid `models.json` is a hard startup failure with
 * field-level `ConfigError.fields`; it never silently falls back to another
 * source. Secrets may be inline (`apiKey`) in the server-only file or referenced
 * from the environment (`apiKeyEnv`).
 */
import { chmodSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createModels, createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { CONFIG_KEYS, ConfigError, DEFAULT_LIMITS } from "../config.mjs";
import { atomicWriteFile } from "../fs/atomic.mjs";
import { OPENAI_COMPATIBLE_COMPAT } from "./compat.mjs";
import {
  MODEL_DISCOVERY_ERROR,
  ModelDiscoveryError,
  discoverUpstreamModels,
} from "./discover.mjs";

export const MODEL_REGISTRY_ENV = Object.freeze({
  models: "CLOUD_PI_MODELS",
  file: "CLOUD_PI_MODELS_FILE",
  stateDir: "CLOUD_AGENT_STATE_DIR",
});

export const MODEL_REGISTRY_STATE_FILE = "models.json";

export const MODEL_REGISTRY_DEFAULTS = Object.freeze({
  contextWindow: DEFAULT_LIMITS.contextWindow,
  maxOutputTokens: DEFAULT_LIMITS.maxOutputTokens,
  supportsVision: false,
});

/** Only APIs this runtime has actually implemented and verified. */
export const SUPPORTED_MODEL_APIS = Object.freeze(["openai-completions"]);

/** Registry ids are public path segments for the management API. */
export const MODEL_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,200}$/;

const BOUNDS = Object.freeze({
  contextWindow: { min: 1_024, max: 10_000_000 },
  maxOutputTokens: { min: 1, max: 1_000_000 },
});

/** Machine-readable registry failures; messages never contain secret values. */
export const MODEL_REGISTRY_ERROR = Object.freeze({
  UNKNOWN_MODEL: "unknown_model",
  MODEL_DISABLED: "model_disabled",
  INVALID_MODEL: "invalid_model",
  MODEL_EXISTS: "model_exists",
  DEFAULT_PROTECTED: "default_model_protected",
  LAST_ENABLED: "last_enabled_model",
  MODEL_IN_USE: "model_in_use",
  DISCOVERY_UNAVAILABLE: "model_discovery_unavailable",
});

export class ModelRegistryError extends Error {
  constructor(code, message, { fields } = {}) {
    super(message);
    this.name = "ModelRegistryError";
    this.code = code;
    if (fields !== undefined) this.fields = Object.freeze([...fields]);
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
        // Optional: the legacy single-model environment may still describe a
        // vision-capable model, otherwise it stays text-only.
        supportsVision: /^(1|true|yes|on)$/i.test(present(env[CONFIG_KEYS.supportsVision])),
        enabled: true,
        default: true,
      },
    ],
  };
}

/** Resolve `<stateDir>/models.json`; `null` when no state directory is used. */
export function resolveModelRegistryStateFile({ stateDir, env = process.env } = {}) {
  const dir = present(stateDir) || present(env?.[MODEL_REGISTRY_ENV.stateDir]);
  return dir ? join(resolve(dir), MODEL_REGISTRY_STATE_FILE) : null;
}

function readStateDocument(stateFile) {
  let raw;
  try {
    raw = readFileSync(stateFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw new ConfigError(
      [MODEL_REGISTRY_STATE_FILE],
      `${MODEL_REGISTRY_STATE_FILE} must be readable JSON: ${error?.code ?? "read error"}`,
    );
  }
  const document = {
    source: MODEL_REGISTRY_STATE_FILE,
    stateFile,
    ...normalizeDocument(parseJson(raw, MODEL_REGISTRY_STATE_FILE), MODEL_REGISTRY_STATE_FILE),
  };
  // The state file holds provider keys. Tighten a pre-existing broad mode on
  // startup; a read-only filesystem is not a startup failure beyond this.
  try {
    chmodSync(stateFile, 0o600);
  } catch {
    // Best-effort hardening only.
  }
  return document;
}

/**
 * Read the raw registry document from the state file, the environment or a
 * server-only file. Throws `ConfigError` (field names only) when an explicitly
 * configured source is unreadable or malformed.
 *
 * @param {Record<string,string|undefined>} [env]
 * @param {{ stateDir?: string, stateFile?: string }} [options]
 */
export function readModelRegistryDocument(env = process.env, { stateDir, stateFile } = {}) {
  const resolvedStateFile = stateFile ?? resolveModelRegistryStateFile({ stateDir, env });
  if (resolvedStateFile) {
    const state = readStateDocument(resolvedStateFile);
    if (state) return state;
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
  const inline = present(env[MODEL_REGISTRY_ENV.models]);
  if (inline) {
    return {
      source: MODEL_REGISTRY_ENV.models,
      ...normalizeDocument(parseJson(inline, MODEL_REGISTRY_ENV.models), MODEL_REGISTRY_ENV.models),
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

/** Management projection: metadata and key presence only, never the key/address. */
function adminInfo(entry, defaultModelId) {
  return {
    id: entry.id,
    name: entry.name,
    provider: entry.provider,
    modelId: entry.modelId,
    contextWindow: entry.contextWindow,
    maxOutputTokens: entry.maxOutputTokens,
    supportsVision: entry.supportsVision,
    enabled: entry.enabled,
    isDefault: entry.id === defaultModelId,
    hasApiKey: Boolean(entry.apiKey),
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

function buildState(registryDocument, env) {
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

  return {
    source: registryDocument.source ?? "document",
    stateFile: registryDocument.stateFile ?? null,
    entries,
    byId,
    groups,
    defaultModelId,
    models,
  };
}

function describeEntry(state, entry) {
  const group = state.groups.get(entry.provider);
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

function serializeEntry(entry) {
  const out = {
    id: entry.id,
    name: entry.name,
    provider: entry.provider,
    modelId: entry.modelId,
    api: entry.api,
    baseUrl: entry.baseUrl,
    contextWindow: entry.contextWindow,
    maxOutputTokens: entry.maxOutputTokens,
    supportsVision: entry.supportsVision,
    enabled: entry.enabled,
  };
  // Preserve how the key was supplied without ever materializing an env
  // reference into the state file.
  if (entry.apiKeyEnv) out.apiKeyEnv = entry.apiKeyEnv;
  else if (entry.apiKey) out.apiKey = entry.apiKey;
  return out;
}

function serializeDocument(state) {
  return {
    defaultModelId: state.defaultModelId,
    models: state.entries.filter(Boolean).map(serializeEntry),
  };
}

function invalidModel(error) {
  if (error instanceof ConfigError) {
    return new ModelRegistryError(
      MODEL_REGISTRY_ERROR.INVALID_MODEL,
      `invalid model registry configuration: ${error.fields.join(", ")}`,
      { fields: error.fields },
    );
  }
  return error;
}

function assertModelId(id) {
  if (typeof id !== "string" || !MODEL_ID_PATTERN.test(id)) {
    throw new ModelRegistryError(
      MODEL_REGISTRY_ERROR.INVALID_MODEL,
      "model id must match [A-Za-z0-9._-] and be 1-200 characters",
      { fields: ["id"] },
    );
  }
  return id;
}

function prepareNewEntry(raw) {
  if (!isObject(raw)) {
    throw new ModelRegistryError(MODEL_REGISTRY_ERROR.INVALID_MODEL, "request body must be a JSON object", {
      fields: ["body"],
    });
  }
  const id = present(raw.id) || present(raw.modelId);
  assertModelId(id);
  return {
    ...raw,
    id,
    provider: present(raw.provider) || id,
    modelId: present(raw.modelId) || id,
  };
}

function defaultRequested(raw) {
  return raw?.default === true || raw?.isDefault === true;
}

/**
 * Build the registry from the state file, an environment or an explicit document.
 *
 * The returned object is mutable through the management methods below; reads
 * always project the current state, so a successful write is effective for the
 * next conversation/run without a process restart.
 *
 * @param {{ env?: Record<string,string|undefined>, document?: object,
 *   stateDir?: string, stateFile?: string }} [options]
 */
export function createModelRegistry({ env = process.env, document, stateDir, stateFile } = {}) {
  const resolvedStateFile = stateFile ?? resolveModelRegistryStateFile({ stateDir, env });
  const registryDocument = document ?? readModelRegistryDocument(env, { stateFile: resolvedStateFile ?? undefined });
  let state = buildState(registryDocument, env);

  async function apply(candidateDocument) {
    let nextState;
    try {
      nextState = buildState(candidateDocument, env);
    } catch (error) {
      throw invalidModel(error);
    }
    if (resolvedStateFile) {
      const persisted = serializeDocument(nextState);
      await atomicWriteFile(resolvedStateFile, `${JSON.stringify(persisted, null, 2)}\n`, { mode: 0o600 });
      nextState = { ...nextState, source: MODEL_REGISTRY_STATE_FILE, stateFile: resolvedStateFile };
    }
    state = nextState;
    return state;
  }

  function currentDocument() {
    return serializeDocument(state);
  }

  function requireEntry(id) {
    const entry = state.byId.get(id);
    if (!entry) {
      throw new ModelRegistryError(MODEL_REGISTRY_ERROR.UNKNOWN_MODEL, "model is not registered");
    }
    return entry;
  }

  return {
    get source() {
      return state.source;
    },
    get stateFile() {
      return state.stateFile;
    },
    get defaultModelId() {
      return state.defaultModelId;
    },
    /** Public, serializable model metadata. Never contains keys or addresses. */
    listPublic() {
      return state.entries
        .filter((entry) => entry?.enabled)
        .map((entry) => publicInfo(entry, state.defaultModelId));
    },
    /** Management metadata (all entries), still without keys or addresses. */
    listAdmin() {
      return state.entries
        .filter(Boolean)
        .map((entry) => adminInfo(entry, state.defaultModelId));
    },
    getModelInfo(modelId) {
      const entry = state.byId.get(modelId);
      return entry ? publicInfo(entry, state.defaultModelId) : undefined;
    },
    /**
     * Resolve a selected model to its internal descriptor. Throws a classified
     * `ModelRegistryError`; callers map it to 400 (unknown) or 403 (disabled).
     */
    resolve(modelId) {
      const entry = state.byId.get(modelId);
      if (!entry) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.UNKNOWN_MODEL, "model is not registered");
      }
      if (!entry.enabled) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.MODEL_DISABLED, "model is not enabled");
      }
      return describeEntry(state, entry);
    },
    /** Add a model. The write is validated, persisted and effective immediately. */
    async createModel(raw) {
      const prepared = prepareNewEntry(raw);
      if (state.byId.has(prepared.id)) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.MODEL_EXISTS, `model ${prepared.id} already exists`);
      }
      const candidate = currentDocument();
      candidate.models.push(prepared);
      if (defaultRequested(raw) || (state.defaultModelId === null && prepared.enabled !== false)) {
        candidate.defaultModelId = prepared.id;
      }
      const next = await apply(candidate);
      return adminInfo(next.byId.get(prepared.id), next.defaultModelId);
    },
    /** Update mutable fields, including enabling/disabling and the default flag. */
    async updateModel(id, patch) {
      assertModelId(id);
      if (!isObject(patch)) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.INVALID_MODEL, "request body must be a JSON object", {
          fields: ["body"],
        });
      }
      const existing = requireEntry(id);
      const allowed = new Set([
        "name",
        "provider",
        "modelId",
        "api",
        "baseUrl",
        "apiKey",
        "apiKeyEnv",
        "contextWindow",
        "maxOutputTokens",
        "supportsVision",
        "enabled",
        "default",
        "isDefault",
      ]);
      const unknown = Object.keys(patch).filter((key) => !allowed.has(key));
      if (unknown.length > 0) {
        throw new ModelRegistryError(
          MODEL_REGISTRY_ERROR.INVALID_MODEL,
          `unsupported model field(s): ${unknown.join(", ")}`,
          { fields: unknown },
        );
      }
      if (patch.id !== undefined && patch.id !== id) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.INVALID_MODEL, "model id cannot be changed", {
          fields: ["id"],
        });
      }

      const merged = serializeEntry(existing);
      for (const key of [
        "name",
        "provider",
        "modelId",
        "api",
        "baseUrl",
        "contextWindow",
        "maxOutputTokens",
        "supportsVision",
        "enabled",
      ]) {
        if (patch[key] !== undefined) merged[key] = patch[key];
      }
      if (patch.apiKey !== undefined) {
        if (typeof patch.apiKey !== "string" || patch.apiKey.trim().length === 0) {
          throw new ModelRegistryError(MODEL_REGISTRY_ERROR.INVALID_MODEL, "apiKey must be a non-empty string", {
            fields: ["apiKey"],
          });
        }
        merged.apiKey = patch.apiKey.trim();
        delete merged.apiKeyEnv;
      }
      if (patch.apiKeyEnv !== undefined) {
        if (typeof patch.apiKeyEnv !== "string" || patch.apiKeyEnv.trim().length === 0) {
          throw new ModelRegistryError(MODEL_REGISTRY_ERROR.INVALID_MODEL, "apiKeyEnv must be a non-empty string", {
            fields: ["apiKeyEnv"],
          });
        }
        merged.apiKeyEnv = patch.apiKeyEnv.trim();
        delete merged.apiKey;
      }

      const wantsDefault = defaultRequested(patch);
      const clearsDefault = patch.default === false || patch.isDefault === false;
      if (clearsDefault && id === state.defaultModelId) {
        throw new ModelRegistryError(
          MODEL_REGISTRY_ERROR.DEFAULT_PROTECTED,
          "the default model cannot be unset; designate another model as default first",
        );
      }
      if (merged.enabled === false && id === state.defaultModelId) {
        throw new ModelRegistryError(
          MODEL_REGISTRY_ERROR.DEFAULT_PROTECTED,
          "the default model cannot be disabled; designate another model as default first",
        );
      }
      if (merged.enabled === false) {
        const remainingEnabled = state.entries.filter(
          (entry) => entry && entry.enabled && entry.id !== id,
        ).length;
        if (remainingEnabled === 0) {
          throw new ModelRegistryError(
            MODEL_REGISTRY_ERROR.LAST_ENABLED,
            "at least one model must remain enabled",
          );
        }
      }

      const candidate = currentDocument();
      const index = candidate.models.findIndex((entry) => entry.id === id);
      if (index === -1) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.UNKNOWN_MODEL, "model is not registered");
      }
      candidate.models[index] = merged;
      if (wantsDefault) candidate.defaultModelId = id;
      const next = await apply(candidate);
      return adminInfo(next.byId.get(id), next.defaultModelId);
    },
    /**
     * Discover upstream model names for the model form (AGT-145). A saved
     * entry may supply its own baseUrl/apiKey, but a saved key is never sent
     * to a different baseUrl.
     */
    async discoverModels(raw) {
      if (!isObject(raw)) {
        throw new ModelRegistryError(MODEL_REGISTRY_ERROR.INVALID_MODEL, "request body must be a JSON object", {
          fields: ["body"],
        });
      }
      for (const field of ["id", "baseUrl", "apiKey"]) {
        if (raw[field] !== undefined && raw[field] !== null && typeof raw[field] !== "string") {
          throw new ModelRegistryError(MODEL_REGISTRY_ERROR.INVALID_MODEL, `${field} must be a string`, {
            fields: [field],
          });
        }
      }

      const id = present(raw.id);
      let entry;
      if (id) {
        entry = state.byId.get(id);
        if (!entry) {
          throw new ModelRegistryError(MODEL_REGISTRY_ERROR.UNKNOWN_MODEL, "model is not registered");
        }
      }
      const savedBaseUrl = entry?.baseUrl;
      const savedApiKey = entry?.apiKey;
      const providedBaseUrl = present(raw.baseUrl);
      const providedApiKey = present(raw.apiKey);

      let effectiveBaseUrl;
      if (providedBaseUrl) {
        const fields = [];
        effectiveBaseUrl = parseBaseUrl(providedBaseUrl, "baseUrl", fields);
        if (!effectiveBaseUrl) {
          throw new ModelRegistryError(
            MODEL_REGISTRY_ERROR.INVALID_MODEL,
            "baseUrl must be an http(s) URL without credentials, query or hash",
            { fields: ["baseUrl"] },
          );
        }
      } else {
        effectiveBaseUrl = savedBaseUrl;
      }
      if (!effectiveBaseUrl) {
        throw new ModelRegistryError(
          MODEL_REGISTRY_ERROR.INVALID_MODEL,
          "Base URL is required to discover models; fill in Base URL and API key",
          { fields: ["baseUrl"] },
        );
      }

      let effectiveApiKey;
      if (providedApiKey) {
        effectiveApiKey = providedApiKey;
      } else {
        effectiveApiKey = savedApiKey;
      }
      if (!effectiveApiKey) {
        throw new ModelRegistryError(
          MODEL_REGISTRY_ERROR.INVALID_MODEL,
          "API key is required to discover models; fill in Base URL and API key",
          { fields: ["apiKey"] },
        );
      }
      if (!providedApiKey && savedApiKey && savedBaseUrl && effectiveBaseUrl !== savedBaseUrl) {
        throw new ModelRegistryError(
          MODEL_REGISTRY_ERROR.INVALID_MODEL,
          "更换 Base URL 时请同时填写新的 API 密钥（provide a new API key when changing baseUrl）",
          { fields: ["apiKey"] },
        );
      }

      try {
        return await discoverUpstreamModels({ baseUrl: effectiveBaseUrl, apiKey: effectiveApiKey });
      } catch (error) {
        if (error instanceof ModelDiscoveryError) {
          if (error.code === MODEL_DISCOVERY_ERROR.UPSTREAM_UNAVAILABLE) {
            throw new ModelRegistryError(MODEL_REGISTRY_ERROR.DISCOVERY_UNAVAILABLE, error.message);
          }
          throw new ModelRegistryError(MODEL_REGISTRY_ERROR.INVALID_MODEL, error.message);
        }
        throw error;
      }
    },
    /** Delete a model. Default and last-enabled models are protected. */
    async deleteModel(id) {
      assertModelId(id);
      const existing = requireEntry(id);
      if (id === state.defaultModelId) {
        throw new ModelRegistryError(
          MODEL_REGISTRY_ERROR.DEFAULT_PROTECTED,
          "the default model cannot be deleted; designate another model as default first",
        );
      }
      const remainingEnabled = state.entries.filter(
        (entry) => entry && entry.enabled && entry.id !== existing.id,
      ).length;
      if (existing.enabled && remainingEnabled === 0) {
        throw new ModelRegistryError(
          MODEL_REGISTRY_ERROR.LAST_ENABLED,
          "at least one model must remain enabled",
        );
      }
      const candidate = currentDocument();
      candidate.models = candidate.models.filter((entry) => entry.id !== id);
      await apply(candidate);
      return { id, deleted: true };
    },
    describe() {
      return {
        source: state.source,
        modelCount: state.entries.filter((entry) => entry?.enabled).length,
        defaultModelId: state.defaultModelId,
        persistent: Boolean(resolvedStateFile),
      };
    },
  };
}
