/**
 * Stateless MCP 2026-07-28 server adapter (AGT-109).
 *
 * This is a transport/authorization adapter only. It never creates a second
 * execution kernel: `ask` delegates to the existing `createAskService()`
 * instance, which owns runtime execution, persistence and quota. The MCP layer
 * only maps JSON-RPC requests onto that service and maps its run records back
 * to MCP tool results.
 */
import { ASK_LIMITS, isValidAskRunId } from "../api/ask-service.mjs";
import { createMcpAuthenticator } from "./auth.mjs";
import {
  MCP_DEFAULTS,
  MCP_PROTOCOL_VERSION,
  MCP_RESOURCE_METADATA_PATH,
  MCP_RESOURCE_PATH,
  loadMcpConfig,
} from "./config.mjs";
import { MCP_TOOL_DEFINITIONS, MCP_TOOL_NAMES } from "./declaration.mjs";

const SERVER_INFO = Object.freeze({ name: "mira-cloud-pi", version: "0.1.0" });
const TERMINAL_STATUS = new Set(["done", "error", "cancelled"]);
const TTL_MS = 300_000;
const CACHE_SCOPE = "private";
const TOOL_POLL_MS = 25;

export const MCP_ERROR = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  HEADER_MISMATCH: -32020,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
});

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result: { ...result, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } } };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function textResult(text, { isError = false, structuredContent } = {}) {
  return {
    resultType: "complete",
    content: [{ type: "text", text: typeof text === "string" ? text : String(text ?? "") }],
    ...(structuredContent === undefined ? {} : { structuredContent }),
    ...(isError ? { isError: true } : { isError: false }),
  };
}

function errorResult(text, structuredContent) {
  return textResult(text, { isError: true, structuredContent });
}

function terminal(status) {
  return TERMINAL_STATUS.has(status);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeHeaderValue(value) {
  if (typeof value !== "string" || !value.startsWith("=?base64?") || !value.endsWith("?=")) return value;
  try {
    return Buffer.from(value.slice("=?base64?".length, -2), "base64").toString("utf8");
  } catch {
    return value;
  }
}

function cursorOffset(cursor) {
  if (cursor === undefined) return 0;
  if (typeof cursor !== "string" || cursor.length === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!isObject(parsed) || !Number.isSafeInteger(parsed.offset) || parsed.offset < 0) return null;
    return parsed.offset;
  } catch {
    return null;
  }
}

function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64url");
}

function validateDiscoverMeta(meta) {
  if (!isObject(meta)) return "params._meta is required";
  if (meta["io.modelcontextprotocol/protocolVersion"] !== MCP_PROTOCOL_VERSION) {
    return "params._meta['io.modelcontextprotocol/protocolVersion'] must match the request version";
  }
  if (!isObject(meta["io.modelcontextprotocol/clientCapabilities"])) {
    return "params._meta['io.modelcontextprotocol/clientCapabilities'] is required";
  }
  return null;
}

/**
 * Create one stateless MCP service.
 *
 * @param {object} options
 * @param {object|null} [options.ask] existing Ask service
 * @param {object} [options.config] `loadMcpConfig()` result
 * @param {Function} [options.authenticate] bearer verifier seam
 * @param {() => number} [options.now]
 * @param {number} [options.toolTimeoutMs]
 * @param {number} [options.pageSize]
 * @param {object} [options.logger]
 */
export function createMcpService({
  ask = null,
  config = loadMcpConfig(process.env),
  authenticate,
  fetchImpl,
  verifySession,
  verifyServiceCredential,
  authorizeAccount,
  now = () => Date.now(),
  toolTimeoutMs = config.toolTimeoutMs ?? MCP_DEFAULTS.toolTimeoutMs,
  pageSize = config.pageSize ?? MCP_DEFAULTS.pageSize,
  logger = {},
} = {}) {
  const auth = createMcpAuthenticator({
    config,
    now,
    logger,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(verifySession ? { verifySession } : {}),
    ...(verifyServiceCredential ? { verifyServiceCredential } : {}),
    ...(authorizeAccount ? { authorizeAccount } : {}),
  });
  const verify = typeof authenticate === "function" ? authenticate : auth.authenticate;
  const clock = typeof now === "function" ? now : () => Number(now);
  const pageLimit = Number.isSafeInteger(pageSize) && pageSize > 0 ? pageSize : MCP_DEFAULTS.pageSize;

  function resourceMetadata() {
    return {
      resource: config.resource,
      resource_name: "Mira Cloud Pi Ask",
      authorization_servers: [config.authOrigin],
      scopes_supported: [config.scope],
      bearer_methods_supported: ["header"],
    };
  }

  function challengeHeader(result) {
    return {
      "www-authenticate":
        typeof result?.challenge === "string" && result.challenge.length > 0
          ? result.challenge
          : challengeForUnavailable(),
    };
  }

  function challengeForUnavailable() {
    return `Bearer realm="mira-cloud-pi", resource_metadata="${config.resourceMetadataUrl}"${config.scope ? `, scope="${config.scope}"` : ""}`;
  }

  async function handleHttp({ method, pathname, headers = {}, body }) {
    if (pathname === MCP_RESOURCE_METADATA_PATH || pathname === `${MCP_RESOURCE_METADATA_PATH}/mcp`) {
      if (String(method).toUpperCase() !== "GET") {
        return { status: 405, body: { error: "method_not_allowed" }, headers: { allow: "GET" } };
      }
      return {
        status: 200,
        body: resourceMetadata(),
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" },
      };
    }
    if (pathname !== MCP_RESOURCE_PATH && pathname !== `${MCP_RESOURCE_PATH}/`) {
      return { status: 404, body: { error: "not_found" } };
    }
    if (String(method).toUpperCase() !== "POST") {
      return { status: 405, body: { error: "method_not_allowed" }, headers: { allow: "POST" } };
    }
    return await handlePost({ headers, body });
  }

  async function handlePost({ headers, body }) {
    let authResult;
    try {
      authResult = await verify(headers.authorization);
    } catch (error) {
      logger.warn?.(`mcp: authentication failed (${error?.name ?? "Error"})`);
      authResult = { ok: false, status: 503, challenge: challengeForUnavailable() };
    }
    if (!authResult?.ok) {
      return {
        status: authResult?.status ?? 401,
        body: jsonRpcError(undefined, MCP_ERROR.INVALID_REQUEST, "unauthorized"),
        headers: challengeHeader(authResult ?? {}),
      };
    }

    const protocolHeader = headers["mcp-protocol-version"];
    const methodHeader = headers["mcp-method"];
    const nameHeader = headers["mcp-name"];

    if (!isObject(body)) {
      return { status: 400, body: jsonRpcError(undefined, MCP_ERROR.INVALID_REQUEST, "request body must be a JSON object") };
    }
    const id = typeof body.id === "string" || typeof body.id === "number" ? body.id : undefined;
    if (body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      return { status: 400, body: jsonRpcError(id, MCP_ERROR.INVALID_REQUEST, "invalid JSON-RPC request") };
    }
    if (typeof protocolHeader !== "string" || protocolHeader.length === 0) {
      return {
        status: 400,
        body: jsonRpcError(id, MCP_ERROR.HEADER_MISMATCH, "MCP-Protocol-Version header is required"),
      };
    }
    if (typeof methodHeader !== "string" || methodHeader !== body.method) {
      return {
        status: 400,
        body: jsonRpcError(id, MCP_ERROR.HEADER_MISMATCH, "Mcp-Method header does not match the request method"),
      };
    }
    if (protocolHeader !== MCP_PROTOCOL_VERSION) {
      return {
        status: 400,
        body: jsonRpcError(id, MCP_ERROR.UNSUPPORTED_PROTOCOL_VERSION, "unsupported protocol version", {
          supported: [MCP_PROTOCOL_VERSION],
        }),
      };
    }

    const params = isObject(body.params) ? body.params : {};
    if (params._meta !== undefined) {
      const version = params._meta?.["io.modelcontextprotocol/protocolVersion"];
      if (version !== undefined && version !== protocolHeader) {
        return {
          status: 400,
          body: jsonRpcError(id, MCP_ERROR.HEADER_MISMATCH, "protocol version header and body _meta do not match"),
        };
      }
    }
    if (body.method === "tools/call") {
      if (typeof nameHeader !== "string" || decodeHeaderValue(nameHeader) !== params.name) {
        return {
          status: 400,
          body: jsonRpcError(id, MCP_ERROR.HEADER_MISMATCH, "Mcp-Name header does not match params.name"),
        };
      }
    }

    const metaError = validateDiscoverMeta(params._meta);
    if (metaError) {
      return { status: 400, body: jsonRpcError(id, MCP_ERROR.INVALID_PARAMS, metaError) };
    }

    if (body.method === "server/discover") {
      return {
        status: 200,
        body: jsonRpcResult(id, {
          resultType: "complete",
          supportedVersions: [MCP_PROTOCOL_VERSION],
          capabilities: { tools: { listChanged: false } },
          instructions:
            "Mira Cloud Pi exposes an ask tool. The account is derived from the bearer credential; never pass an account.",
          ttlMs: TTL_MS,
          cacheScope: CACHE_SCOPE,
        }),
      };
    }

    if (body.method === "tools/list") {
      const cursor = params.cursor;
      const offset = cursorOffset(cursor);
      if (offset === null) {
        return { status: 400, body: jsonRpcError(id, MCP_ERROR.INVALID_PARAMS, "invalid cursor") };
      }
      const page = MCP_TOOL_DEFINITIONS.slice(offset, offset + pageLimit);
      const next = offset + page.length;
      return {
        status: 200,
        body: jsonRpcResult(id, {
          resultType: "complete",
          tools: page,
          ...(next < MCP_TOOL_DEFINITIONS.length ? { nextCursor: encodeCursor(next) } : {}),
          ttlMs: TTL_MS,
          cacheScope: CACHE_SCOPE,
        }),
      };
    }

    if (body.method === "tools/call") {
      if (typeof params.name !== "string" || !MCP_TOOL_NAMES.includes(params.name)) {
        return {
          status: 200,
          body: jsonRpcError(id, MCP_ERROR.INVALID_PARAMS, `Unknown tool: ${String(params.name)}`),
        };
      }
      const args = params.arguments === undefined ? {} : params.arguments;
      if (!isObject(args)) {
        return { status: 200, body: jsonRpcError(id, MCP_ERROR.INVALID_PARAMS, "arguments must be a JSON object") };
      }
      let result;
      try {
        result = await callTool(params.name, args, authResult.accountId);
      } catch (error) {
        logger.warn?.(`mcp: tool call failed (${error?.name ?? "Error"})`);
        result = errorResult("tool execution failed");
      }
      return { status: 200, body: jsonRpcResult(id, result) };
    }

    return {
      status: 404,
      body: jsonRpcError(id, MCP_ERROR.METHOD_NOT_FOUND, `Method not found: ${body.method}`),
    };
  }

  function hasOnlyKeys(value, allowed) {
    return Object.keys(value).every((key) => allowed.has(key));
  }

  async function callTool(name, args, accountId) {
    if (name === "ask") return await callAsk(args, accountId);
    return await callAskStatus(args, accountId);
  }

  async function callAsk(args, accountId) {
    if (!hasOnlyKeys(args, new Set(["prompt", "maxOutputTokens"]))) {
      return errorResult(
        "Invalid arguments: only prompt and maxOutputTokens are accepted. The account is derived from the bearer credential.",
      );
    }
    if (!ask) return errorResult("ask service is not configured");
    const prompt = args.prompt;
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      return errorResult("Invalid arguments: prompt is required");
    }
    if (prompt.length > ASK_LIMITS.maxPromptChars) {
      return errorResult(`Invalid arguments: prompt exceeds ${ASK_LIMITS.maxPromptChars} characters`);
    }
    const body = { prompt };
    if (args.maxOutputTokens !== undefined) body.maxOutputTokens = args.maxOutputTokens;

    let created;
    try {
      created = await ask.create(body, { accountId });
    } catch (error) {
      return errorResult(`ask could not be started: ${safeMessage(error)}`);
    }
    const runId = created?.runId;
    if (typeof runId !== "string" || !isValidAskRunId(runId)) {
      return errorResult("ask service did not return a valid runId");
    }

    const deadline = clock() + toolTimeoutMs;
    let current = null;
    while (clock() < deadline) {
      try {
        current = await ask.get(runId, { accountId });
      } catch (error) {
        return errorResult(`ask run ${runId} could not be read: ${safeMessage(error)}`);
      }
      if (terminal(current?.status)) break;
      await delay(TOOL_POLL_MS);
    }
    if (!current || !terminal(current.status)) {
      return errorResult(`ask run ${runId} did not finish before the tool deadline; use ask_status with this runId`);
    }
    const structured = {
      runId,
      answer: typeof current.answer === "string" ? current.answer : "",
      finishReason: typeof current.finishReason === "string" ? current.finishReason : null,
      usage: current.usage ?? null,
    };
    if (current.status === "done") {
      return textResult(structured.answer, { structuredContent: structured });
    }
    return errorResult(
      `ask run ${runId} ended with status ${current.status}`,
      structured,
    );
  }

  async function callAskStatus(args, accountId) {
    if (!hasOnlyKeys(args, new Set(["runId"]))) {
      return errorResult("Invalid arguments: only runId is accepted");
    }
    if (!ask) return errorResult("ask service is not configured");
    if (typeof args.runId !== "string" || !isValidAskRunId(args.runId)) {
      return errorResult("Invalid arguments: runId is malformed");
    }
    let current;
    try {
      current = await ask.get(args.runId, { accountId });
    } catch (error) {
      if (error?.code === "not_found" || error?.status === 404) {
        return errorResult(`404 ask run ${args.runId} not found`);
      }
      return errorResult(`ask run ${args.runId} could not be read: ${safeMessage(error)}`);
    }
    if (!current) return errorResult(`404 ask run ${args.runId} not found`);
    return textResult(
      `ask run ${args.runId} is ${current.status}`,
      {
        structuredContent: {
          runId: current.runId,
          status: current.status,
          answer: typeof current.answer === "string" ? current.answer : "",
          finishReason: typeof current.finishReason === "string" ? current.finishReason : null,
          usage: current.usage ?? null,
        },
      },
    );
  }

  function safeMessage(error) {
    if (error && typeof error.message === "string" && error.message.length <= 200) return error.message;
    return "service failure";
  }

  return {
    handleHttp,
    resourceMetadata,
    config,
    toolNames: MCP_TOOL_NAMES,
  };
}

export { MCP_PROTOCOL_VERSION, MCP_RESOURCE_METADATA_PATH, MCP_RESOURCE_PATH };
