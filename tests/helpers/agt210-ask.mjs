import assert from "node:assert/strict";
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/config.mjs";

export async function verifyAskIsolation({ origin, conversationToken, askToken }) {
  async function callAsk(authorization) {
    const response = await fetch(new URL("/mcp", origin), {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        "mcp-method": "tools/call",
        "mcp-name": "ask",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: { prompt: "请回答山海" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    return { status: response.status, body: await response.json() };
  }

  const denied = await callAsk(conversationToken);
  assert.equal(denied.status, 401);
  assert.equal(denied.body.result, undefined);

  const threads = await fetch(new URL("/v1/conversations", origin), {
    headers: { authorization: askToken },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(threads.status, 401);
  assert.equal((await threads.json()).error.code, "unauthenticated");

  const accepted = await callAsk(askToken);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.result.isError, false);
  assert.equal(accepted.body.result.structuredContent.answer, "山海");
}
