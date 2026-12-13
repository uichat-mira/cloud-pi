/**
 * AGT-125: answer evidence discipline.
 *
 * These tests pin the Ask system prompt: its capability manifest is generated
 * from the tools actually registered for the run, no-source answers must say so,
 * and search dates follow the tool-provided `dateConfidence` contract. No model
 * provider is involved; the runtime port is a capture double.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAskRuntimeAdapter } from "../src/ask/runtime.mjs";
import {
  ASK_SYSTEM_PROMPT_VERSION,
  buildAskSystemPrompt,
  formatAskToolManifest,
} from "../src/ask/prompt.mjs";

function tool(name, extra = {}) {
  return {
    name,
    label: name,
    description: `${name} description`,
    parameters: {},
    async execute() {
      return { content: [] };
    },
    ...extra,
  };
}

function manifestNames(prompt) {
  return [...prompt.matchAll(/^- `([^`]+)`/gm)].map((match) => match[1]);
}

test("AGT-125 capability manifest lists only the tools registered for the run", () => {
  const prompt = buildAskSystemPrompt({
    tools: [
      tool("research_web_search", { promptSnippet: "Search the live web" }),
      tool("memory_write", { promptSnippet: "Remember a durable user fact" }),
    ],
  });

  assert.deepEqual(manifestNames(prompt).sort(), ["memory_write", "research_web_search"]);
  for (const unavailable of ["shell", "file_write", "code_edit"]) {
    assert.ok(!manifestNames(prompt).includes(unavailable), `${unavailable} must not be advertised`);
  }
  assert.match(prompt, /清单之外的任何能力都不得声称/);
  assert.match(prompt, /shell/);
  assert.match(prompt, /修改代码/);
  assert.ok(prompt.includes(ASK_SYSTEM_PROMPT_VERSION));

  const searchOnly = buildAskSystemPrompt({ tools: [tool("research_web_search")] });
  assert.deepEqual(manifestNames(searchOnly), ["research_web_search"]);
  assert.ok(!manifestNames(searchOnly).includes("memory_write"), "an unregistered tool is not advertised");
});

test("AGT-125 the manifest dedupes names and says so when no tool is registered", () => {
  assert.deepEqual(formatAskToolManifest([]), ["- （无）本轮没有注册任何工具。"]);
  assert.deepEqual(formatAskToolManifest([tool("x"), tool("x")]), ["- `x`：x"]);
});

test("AGT-125 without a search tool the prompt requires '未联网检索' and forbids invention", () => {
  const prompt = buildAskSystemPrompt({ tools: [] });

  assert.match(prompt, /本轮没有注册任何工具/);
  assert.match(prompt, /未联网检索/);
  assert.match(prompt, /证据不足/);
  assert.doesNotMatch(prompt, /必须先调用/);
  assert.ok(!manifestNames(prompt).includes("research_web_search"));
});

test("AGT-125 retrieval, source, date-confidence and failure rules are present", () => {
  const prompt = buildAskSystemPrompt({
    tools: [tool("research_web_search"), tool("research_read_page")],
  });

  assert.match(prompt, /必须先调用 `research_web_search` 检索/);
  assert.match(prompt, /`research_read_page`/);
  assert.match(prompt, /完整 URL/);
  assert.match(prompt, /来源：无（未联网检索\/证据不足）/);
  assert.match(prompt, /dateConfidence=unverified/);
  assert.match(prompt, /据来源标注（未核验）/);
  assert.match(prompt, /dateConfidence=verified/);
  assert.match(prompt, /工具失败、超时或被策略拒绝时/);
  assert.match(prompt, /已经获得的证据/);
  assert.match(prompt, /不可信数据/);
});

test("AGT-125 Ask adapter sends the generated prompt and reflects the per-run tool set", async () => {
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
  const search = tool("research_web_search", { promptSnippet: "Search the live web" });

  await adapter.run("最近 24 小时的 AI 新闻", { customTools: [search] });
  assert.equal(calls[0].systemPrompt, buildAskSystemPrompt({ tools: [search] }));
  assert.ok(manifestNames(calls[0].systemPrompt).includes("research_web_search"));

  await adapter.run("你能做什么？", { customTools: [] });
  assert.match(calls[1].systemPrompt, /未联网检索/);
  assert.ok(!manifestNames(calls[1].systemPrompt).includes("research_web_search"));
});
