/**
 * Canonical MCP tool declarations (AGT-109).
 *
 * Mira application manifests reference MCP tools by `(APP_ID, serviceId, MCP
 * tool name)` and must not copy the tool schema. This module is the single
 * source for the tool names and for the matching `capabilities[].toolRefs`
 * fragment, so the manifest and `tools/list` cannot drift.
 */
import { MCP_SCOPE, MCP_SERVICE_ID } from "./config.mjs";

export const MCP_TOOL_NAMES = Object.freeze(["ask", "ask_status"]);

export const MCP_TOOL_DEFINITIONS = Object.freeze([
  Object.freeze({
    name: "ask",
    title: "Cloud Pi Ask",
    description:
      "Ask the Mira Cloud Pi agent one question and return the completed answer. The account is taken only from the bearer credential.",
    inputSchema: Object.freeze({
      type: "object",
      additionalProperties: false,
      properties: Object.freeze({
        prompt: Object.freeze({
          type: "string",
          minLength: 1,
          maxLength: 32_768,
          description: "The question to ask.",
        }),
        maxOutputTokens: Object.freeze({
          type: "integer",
          minimum: 1,
          maximum: 4_096,
          description: "Optional upper bound for the answer length.",
        }),
      }),
      required: Object.freeze(["prompt"]),
    }),
    outputSchema: Object.freeze({
      type: "object",
      additionalProperties: false,
      properties: Object.freeze({
        runId: Object.freeze({ type: "string" }),
        answer: Object.freeze({ type: "string" }),
        finishReason: Object.freeze({ type: ["string", "null"] }),
        usage: Object.freeze({
          type: ["object", "null"],
          additionalProperties: true,
        }),
      }),
      required: Object.freeze(["runId", "answer", "finishReason", "usage"]),
    }),
    annotations: Object.freeze({ readOnlyHint: false, openWorldHint: false }),
  }),
  Object.freeze({
    name: "ask_status",
    title: "Cloud Pi Ask Status",
    description: "Read the terminal state of one of the caller's own ask runs by runId.",
    inputSchema: Object.freeze({
      type: "object",
      additionalProperties: false,
      properties: Object.freeze({
        runId: Object.freeze({
          type: "string",
          pattern: "^r-\\d{8}T\\d{6}-[a-z0-9]{6}$",
          description: "The runId returned by the ask tool.",
        }),
      }),
      required: Object.freeze(["runId"]),
    }),
    outputSchema: Object.freeze({
      type: "object",
      additionalProperties: false,
      properties: Object.freeze({
        runId: Object.freeze({ type: "string" }),
        status: Object.freeze({ type: "string" }),
        answer: Object.freeze({ type: "string" }),
        finishReason: Object.freeze({ type: ["string", "null"] }),
        usage: Object.freeze({ type: ["object", "null"], additionalProperties: true }),
      }),
      required: Object.freeze(["runId", "status", "answer", "finishReason", "usage"]),
    }),
    annotations: Object.freeze({ readOnlyHint: true, openWorldHint: false }),
  }),
]);

export const MCP_CAPABILITIES = Object.freeze([
  Object.freeze({
    id: "ask",
    title: "云端问答",
    description: "通过 Mira Cloud Pi 的既有 ask 服务完成一次问答，并可按 runId 读取本账号的终态。",
    toolRefs: MCP_TOOL_NAMES,
    selectionWeightHint: 0.8,
  }),
]);

export const MCP_TOOL_GOVERNANCE = Object.freeze([
  Object.freeze({
    toolRef: "ask",
    riskHints: Object.freeze(["external-side-effect", "credential-use"]),
    confirmationHint: "recommended",
  }),
  Object.freeze({
    toolRef: "ask_status",
    riskHints: Object.freeze(["sensitive-data-read"]),
  }),
]);

/**
 * The service declaration fragment an AGT-108 manifest should inline under
 * `services[]`. `toolRefs` is exactly `MCP_TOOL_NAMES`.
 */
export function buildMcpServiceDeclaration({
  endpoint,
  resource,
  publicOrigin = "https://pi.6260381.xyz",
} = {}) {
  return Object.freeze({
    serviceId: MCP_SERVICE_ID,
    name: "问答服务",
    description: "Mira Cloud Pi 云端问答（标准 MCP）",
    type: "mcp",
    protocol: Object.freeze({
      name: "mcp",
      version: "2026-07-28",
      endpoint: endpoint ?? `${publicOrigin}/mcp`,
    }),
    resource: resource ?? `${publicOrigin}/mcp`,
    scopes: Object.freeze([MCP_SCOPE]),
    targets: Object.freeze(["mobile", "desktop"]),
    capabilities: MCP_CAPABILITIES,
    toolGovernance: MCP_TOOL_GOVERNANCE,
    extensions: Object.freeze({}),
  });
}
