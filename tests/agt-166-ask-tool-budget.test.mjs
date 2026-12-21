/**
 * AGT-166: Ask tool budget and explicit budget-exhaustion failure.
 *
 * The real Pi runtime + deterministic faux provider prove that a research +
 * workspace/office tool chain fits inside the raised Ask budget and that a
 * genuine runtime-level exhaustion is classified as a failed run while keeping
 * any partial assistant text. The HTTP/SSE test proves the Ask service turns
 * that failure into a terminal `error` frame instead of `done` + empty answer.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { createAskRuntimeAdapter, ASK_RUNTIME_LIMITS } from "../src/ask/runtime.mjs";
import { createManagementApi } from "../src/api/index.mjs";
import { createAgentRuntime, loadConfig } from "../src/index.mjs";
import { createAgt027RuntimePort } from "../src/research/runtime/agt-027.mjs";
import { createFakeAskStore, openSse } from "./helpers/ask-fixture.mjs";

const BASE_ENV = Object.freeze({
  CLOUD_PI_MODEL_BASE_URL: "https://faux.example.com/v1",
  CLOUD_PI_MODEL_API_KEY: "sk-test-0123456789abcdef",
  CLOUD_PI_MODEL_ID: "faux-model",
  CLOUD_PI_MODEL_PROVIDER_ID: "faux-test",
  CLOUD_PI_MODEL_CONTEXT_WINDOW: "8192",
  CLOUD_PI_MODEL_MAX_OUTPUT_TOKENS: "1024",
  CLOUD_PI_RUN_TIMEOUT_MS: "10000",
  CLOUD_PI_MAX_TOOL_CALLS: "8",
});

async function fauxRuntime() {
  const dir = mkdtempSync(join(tmpdir(), "agt166-session-"));
  const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", name: "Faux model" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  return {
    faux,
    modelRuntime,
    model: faux.getModel(),
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function testTool(name, calls, parameters = Type.Object({ query: Type.Optional(Type.String()) })) {
  return {
    name,
    label: name,
    description: `AGT-166 test tool ${name}`,
    parameters,
    async execute(_toolCallId, params) {
      calls.push(params);
      return { content: [{ type: "text", text: `${name} ok` }], details: {} };
    },
  };
}

describe("AGT-166 runtime budgets", () => {
  test("Ask adapter raises both turn and tool-call limits to 16", async () => {
    const calls = [];
    const adapter = createAskRuntimeAdapter({
      runtimePort: {
        model: { modelId: "fake-model" },
        async runAgent(spec) {
          calls.push(spec);
          return { status: "succeeded", text: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    });
    await adapter.run("question", { customTools: [testTool("research_web_search", [])] });
    assert.equal(ASK_RUNTIME_LIMITS.maxTurnsWithTools, 16);
    assert.equal(calls[0].limits.maxTurns, 16);
    assert.equal(calls[0].limits.maxToolCalls, 16);
  });

  test("6 research calls followed by workspace_write and office_create_docx complete within budget", async (t) => {
    const setup = await fauxRuntime();
    t.after(() => setup.cleanup());

    const searches = [];
    const writes = [];
    const docs = [];
    const tools = [
      testTool("research_web_search", searches),
      testTool("workspace_write", writes, Type.Object({ path: Type.String(), content: Type.String() })),
      testTool("office_create_docx", docs, Type.Object({ title: Type.String() })),
    ];

    const responses = [];
    for (let index = 1; index <= 6; index += 1) {
      responses.push(
        fauxAssistantMessage(
          [fauxToolCall("research_web_search", { query: `天气 ${index}` }, { id: `search-${index}` })],
          { stopReason: "toolUse" },
        ),
      );
    }
    responses.push(
      fauxAssistantMessage(
        [fauxToolCall("workspace_write", { path: "weather.md", content: "draft" }, { id: "write-1" })],
        { stopReason: "toolUse" },
      ),
    );
    responses.push(
      fauxAssistantMessage(
        [fauxToolCall("office_create_docx", { title: "冬季天气分析" }, { id: "docx-1" })],
        { stopReason: "toolUse" },
      ),
    );
    responses.push(fauxAssistantMessage("已完成冬季天气分析并生成文档。"));
    setup.faux.setResponses(responses);

    const baseConfig = loadConfig(BASE_ENV);
    let capturedConfig = null;
    const runtimePort = createAgt027RuntimePort({
      env: {},
      module: {
        loadConfig: () => baseConfig,
        async createAgentRuntime(options) {
          capturedConfig = options.config;
          return createAgentRuntime({
            ...options,
            modelRuntime: setup.modelRuntime,
            model: setup.model,
          });
        },
      },
    });
    const adapter = createAskRuntimeAdapter({ runtimePort });
    const result = await adapter.run("分析今年冬天天气，并生成500字左右docx", { customTools: tools });

    assert.equal(capturedConfig.maxToolCalls, 16, "Ask limits must override the lower runtime default");
    assert.equal(result.status, "succeeded");
    assert.match(result.text, /已完成冬季天气分析/);
    assert.equal(searches.length, 6);
    assert.equal(writes.length, 1);
    assert.equal(docs.length, 1);
  });

  test("runtime tool-budget exhaustion fails the run and preserves partial text", async (t) => {
    const setup = await fauxRuntime();
    t.after(() => setup.cleanup());

    const calls = [];
    const config = loadConfig({ ...BASE_ENV, CLOUD_PI_MAX_TOOL_CALLS: "1" });
    const runtime = await createAgentRuntime({
      config,
      modelRuntime: setup.modelRuntime,
      model: setup.model,
      customTools: [testTool("spy_tool", calls)],
      allowedTools: ["spy_tool"],
    });
    t.after(() => runtime.dispose());

    setup.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("spy_tool", { query: "one" }, { id: "call-1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxText("已生成的部分正文"), fauxToolCall("spy_tool", { query: "two" }, { id: "call-2" })],
        { stopReason: "toolUse" },
      ),
      // Must never be reached after the budget gate terminates the loop.
      fauxAssistantMessage("unexpected final answer"),
    ]);

    const record = await runtime.run("Use spy_tool twice.");
    assert.equal(calls.length, 1, "the over-budget call must not execute");
    assert.equal(record.status, "failed");
    assert.equal(record.error.code, "tool_budget_exhausted");
    assert.match(record.error.message, /工具调用次数已达上限/);
    assert.equal(record.text, "已生成的部分正文");
    assert.deepEqual(
      record.toolCalls.map((call) => [call.name, call.status, call.reason]),
      [
        ["spy_tool", "ok", undefined],
        ["spy_tool", "blocked", "tool_budget_exhausted"],
      ],
    );
  });
});

describe("AGT-166 Ask SSE budget failure", () => {
  test("a budget-exhausted run emits an explicit TOOL_BUDGET_EXHAUSTED error and keeps partial text", async (t) => {
    const portCalls = [];
    const runtime = createAskRuntimeAdapter({
      runtimePort: {
        model: { providerId: "fake", modelId: "fake-model" },
        async runAgent(spec) {
          portCalls.push(spec);
          return {
            status: "failed",
            text: "已检索到的部分素材",
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            toolCalls: [],
            error: { code: "tool_budget_exhausted", message: "工具调用次数已达上限，请简化请求后重试" },
          };
        },
      },
    });

    const store = createFakeAskStore();
    const api = createManagementApi({
      scheduler: { async listSchedules() { return []; } },
      host: "127.0.0.1",
      port: 0,
      env: {},
      logger: { info() {}, warn() {} },
      shutdownTimeoutMs: 300,
      askStore: store,
      askRuntime: runtime,
      askAccountId: "owner-account",
      askQuota: false,
    });
    const address = await api.start();
    t.after(() => api.stop().catch(() => {}));

    const createdResponse = await fetch(new URL("/v1/ask", address.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "分析天气并生成 docx" }),
    });
    assert.equal(createdResponse.status, 202);
    const created = await createdResponse.json();
    const runId = created.data.runId;
    assert.equal(portCalls.length, 1);

    const client = await openSse({ url: `${address.url}/ask/${runId}/events` });
    t.after(() => client.close());
    const error = await client.waitForEvent("error");
    assert.equal(error.data.code, "TOOL_BUDGET_EXHAUSTED");
    assert.match(error.data.message, /工具调用次数已达上限/);
    assert.match(error.data.message, /简化请求/);
    assert.equal(error.data.retryable, false);
    await client.waitForEnd();

    const terminalFrames = client.frames.filter(
      (frame) => frame.event === "done" || frame.event === "error",
    );
    assert.deepEqual(
      terminalFrames.map((frame) => frame.event),
      ["error"],
      "a failed budget run must not also emit done",
    );

    const finalResponse = await fetch(new URL(`/v1/ask/${runId}`, address.url));
    const final = await finalResponse.json();
    assert.equal(final.data.status, "error");
    assert.equal(final.data.finishReason, "error");
    assert.equal(final.data.answer, "已检索到的部分素材");
  });
});
