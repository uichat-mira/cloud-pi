/**
 * Conservative OpenAI-compatible request compatibility defaults.
 *
 * Shared by the live Pi provider registration and the multi-model registry so a
 * selected model behaves the same whichever path assembled it. New API and most
 * compatible gateways accept `max_tokens`, do not understand the
 * `store`/`developer` fields and do not implement `reasoning_effort`.
 */
export const OPENAI_COMPATIBLE_COMPAT = Object.freeze({
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  supportsUsageInStreaming: true,
  maxTokensField: "max_tokens",
});
