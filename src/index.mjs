/**
 * Public interface of the Cloud Pi Agent runtime.
 *
 * AGT-028 (research tools) should depend on this module only:
 * build a runtime with its own extension factories / tool allowlist, then call
 * `run(prompt)`. The run record is the stable contract.
 */
export {
  CONFIG_KEYS,
  CONFIG_VERSION,
  ConfigError,
  DEFAULT_LIMITS,
  SUPPORTED_APIS,
  describeConfig,
  loadConfig,
  normalizeConfig,
  redactSecrets,
} from "./config.mjs";
export { RuntimeError, classifyError } from "./errors.mjs";
export {
  OPENAI_COMPATIBLE_COMPAT,
  createModelRuntime,
  providerRegistration,
} from "./provider.mjs";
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
} from "./models/registry.mjs";
export { createAgentRuntime, isToolAllowed, runAgentOnce } from "./runtime.mjs";
export { LOCAL_READ_TOOL_NAME, createLocalReadTool } from "./tools.mjs";
