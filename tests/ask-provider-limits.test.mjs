import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { createAgentRuntime } from "../src/runtime.mjs";
import { loadConfig } from "../src/config.mjs";
import { createAskRuntimeAdapter } from "../src/ask/runtime.mjs";
import { createAgt027RuntimePort } from "../src/research/runtime/agt-027.mjs";

test("Pi sends the requested output cap and preserves a length stop and partial answer", async (t) => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ content: "partial" }, null], [{}, "length"]]) {
      res.write("data: " + JSON.stringify({
        id: "chatcmpl-local", object: "chat.completion.chunk", created: 0, model: "fixture",
        choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((ok, reject) => server.once("error", reject).listen(0, "127.0.0.1", ok));
  t.after(() => new Promise((ok) => server.close(ok)));
  const env = {
    CLOUD_PI_MODEL_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1",
    CLOUD_PI_MODEL_API_KEY: "fixture-key",
    CLOUD_PI_MODEL_ID: "fixture",
  };
  const runtimePort = createAgt027RuntimePort({ module: { createAgentRuntime, loadConfig }, env });
  const runtime = createAskRuntimeAdapter({ runtimePort });
  const model = Object.freeze({ ...loadConfig(env), id: "fixture", maxOutputTokens: 128, contextWindow: 65536 });
  for (const [limit, cap] of [[32, 32], [512, 128]]) {
    const result = await runtime.run("test", { model, maxOutputTokens: limit });
    const body = requests.at(-1);
    assert.equal(body.max_tokens ?? body.max_completion_tokens, cap);
    assert.equal(result.stopReason, "length");
    assert.equal(result.text, "partial");
  }
});
