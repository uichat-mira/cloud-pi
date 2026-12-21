/**
 * AGT-123: conversation research tools.
 *
 * These tests prove the server-side tool assembly, the per-run budget/timeout
 * behavior, result truncation, and the read-page SSRF refusal that the
 * conversation path inherits. No model provider is involved; the Ask service is
 * a capture double so the composition is observable.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCloudAgentApp, conversationResearchEnabled, loadAppConfig } from "../src/app.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createAskRuntimeAdapter, ASK_RUNTIME_LIMITS } from "../src/ask/runtime.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import {
  createConversationResearchTools,
  INSUFFICIENT_EVIDENCE_NOTE,
  TRUNCATION_MARKER,
} from "../src/conversation/research-tools.mjs";
import { createReadPageTool, readPage } from "../src/research/tools/read-page.mjs";
import { fakeAppDeps } from "./helpers/app-fixture.mjs";
import { sendHtml, sendRedirect, startFixtureServer } from "./helpers/fixture-server.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const NOW = new Date("2026-12-12T03:00:00.000Z");
const ACCOUNT = "acct_agt123";
const SEARCH = "research_web_search";
const READ = "research_read_page";

function fakeTool(name, execute) {
  return { name, label: name, description: name, parameters: {}, execute };
}

function searchResult(text) {
  return {
    content: [{ type: "text", text }],
    details: {
      status: "ok",
      count: 1,
      results: [
        {
          title: "Example story",
          url: "https://example.com/story",
          publishedAt: "2026-12-12T01:00:00.000Z",
          dateConfidence: "unverified",
        },
      ],
    },
    isError: false,
  };
}

function captureAsk() {
  const calls = [];
  return {
    calls,
    async create(_body, options) {
      calls.push(options);
      return {
        runId: "r-20261212T030000-aaaaaa",
        status: "done",
        eventsUrl: "/v1/ask/r-20261212T030000-aaaaaa/events",
      };
    },
    async get() {
      return { runId: "r-20261212T030000-aaaaaa", status: "done", answer: "ok" };
    },
    async deleteRun() {},
  };
}

async function conversationTools(t, research) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt123-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const now = () => new Date(NOW);
  const ask = captureAsk();
  const conversation = createConversationService({
    conversationStore: createConversationStore({ stateDir, env: {}, now }),
    memoryStore: createMemoryStore({ stateDir, env: {}, now }),
    ask,
    now,
    research,
    logger: { warn() {} },
  });
  const created = await conversation.createConversation({}, { accountId: ACCOUNT });
  const turn = await conversation.appendMessage(
    created.conversationId,
    { content: "最近 24 小时发生了什么？" },
    { accountId: ACCOUNT },
  );
  assert.equal(turn.runId, "r-20261212T030000-aaaaaa");
  return ask.calls[0].customTools;
}

test("AGT-123 conversation run exposes search, read-page and memory tools; client cannot select them", async (t) => {
  const tools = await conversationTools(t, {
    enabled: true,
    tools: [fakeTool(SEARCH, async () => searchResult("ok")), fakeTool(READ, async () => searchResult("ok"))],
  });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [SEARCH, READ, "memory_write"],
  );
});

test("AGT-123 disabling research keeps the previous memory-only tool set", async (t) => {
  const tools = await conversationTools(t, {
    enabled: false,
    tools: [fakeTool(SEARCH, async () => searchResult("ok")), fakeTool(READ, async () => searchResult("ok"))],
  });
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["memory_write"],
  );
});

test("AGT-123 composition root hands the conversation service the server-owned research tools", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt123-app-"));
  useTempDir(t, dir);
  const search = fakeTool(SEARCH, async () => searchResult("ok"));
  const read = fakeTool(READ, async () => searchResult("ok"));
  const captured = [];
  const deps = {
    ...fakeAppDeps(),
    loadResearchDeps: async ({ runsDir }) => ({
      runtimePort: { portVersion: 1 },
      toolLayer: { tools: [search, read] },
      rootDir: runsDir,
    }),
    createConversationService: (options) => {
      captured.push(options);
      return {};
    },
  };
  const env = {
    CLOUD_AGENT_CHANNELS: "none",
    CLOUD_AGENT_STATE_DIR: join(dir, "state"),
    RESEARCH_RUNS_DIR: join(dir, "runs"),
    CLOUD_AGENT_API_PORT: "0",
    CLOUD_AGENT_TICK_INTERVAL_MS: "1000",
    CLOUD_AGENT_SHUTDOWN_TIMEOUT_MS: "500",
  };
  const app = createCloudAgentApp({
    env,
    baseDir: dir,
    config: loadAppConfig(env, { baseDir: dir }),
    deps,
    log: () => {},
  });
  await app.start();
  addCleanupStop(t, () => app.stop({ reason: "test" }));

  assert.equal(captured.length, 1);
  assert.equal(captured[0].research.enabled, true);
  assert.deepEqual(captured[0].research.tools, [search, read]);
  assert.equal(conversationResearchEnabled({ CONVERSATION_RESEARCH_ENABLED: "false" }), false);
  assert.equal(conversationResearchEnabled({ CONVERSATION_RESEARCH_ENABLED: "true" }), true);
  assert.equal(conversationResearchEnabled({}), true);
});

test("AGT-123 search is capped by result count, characters and per-run budget", async () => {
  const searchCalls = [];
  const longFenced = `<untrusted_web_content source="web_search:x">\n${"evidence ".repeat(200)}\n</untrusted_web_content>`;
  const wrapped = createConversationResearchTools({
    tools: [
      fakeTool(SEARCH, async (_id, params) => {
        searchCalls.push(params);
        return searchResult(longFenced);
      }),
    ],
    limits: { maxSearches: 2, maxSearchResults: 3, maxResultChars: 180, perToolTimeoutMs: 1_000 },
  });

  const first = await wrapped[0].execute("call-1", { query: "x", maxResults: 99 }, undefined, undefined, {});
  assert.equal(searchCalls[0].maxResults, 3, "the client/model result count is clamped");
  assert.ok(first.content[0].text.length <= 180, "model-facing result stays inside the character cap");
  assert.ok(first.content[0].text.includes(TRUNCATION_MARKER));
  assert.ok(first.content[0].text.includes("</untrusted_web_content>"), "truncation keeps the untrusted fence closed");

  const second = await wrapped[0].execute("call-2", { query: "y" }, undefined, undefined, {});
  assert.equal(second.isError, false);
  const third = await wrapped[0].execute("call-3", { query: "z" }, undefined, undefined, {});
  assert.equal(third.isError, true);
  assert.equal(third.details.error.code, "budget_exceeded");
  assert.match(third.content[0].text, /maxSearches \(2\) exhausted/);
  assert.match(third.content[0].text, /evidence is insufficient/i);
  assert.equal(searchCalls.length, 2, "a refused call never reaches the underlying tool");
});

test("AGT-123 a hanging tool times out and degrades instead of hanging the run", async () => {
  const wrapped = createConversationResearchTools({
    tools: [fakeTool(SEARCH, () => new Promise(() => {}))],
    limits: { perToolTimeoutMs: 25, maxResultChars: 500 },
  });
  const started = Date.now();
  const result = await wrapped[0].execute("call-slow", { query: "x" }, undefined, undefined, {});
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `timeout returned promptly (${elapsed}ms)`);
  assert.equal(result.isError, true);
  assert.equal(result.details.error.code, "timeout");
  assert.match(result.content[0].text, /do not retry/i);
  assert.match(result.content[0].text, /evidence is insufficient/i);
});

test("AGT-123 a failed read-page result tells the model not to fabricate", async () => {
  const wrapped = createConversationResearchTools({
    tools: [
      fakeTool(READ, async () => ({
        content: [{ type: "text", text: "research_read_page failed [blocked_url]" }],
        details: { status: "error", error: { code: "blocked_url", message: "blocked", retryable: false } },
        isError: true,
      })),
    ],
    limits: { perToolTimeoutMs: 1_000 },
  });
  const result = await wrapped[0].execute("call-read", { url: "https://blocked.example" }, undefined, undefined, {});
  assert.equal(result.isError, true);
  assert.equal(result.details.error.code, "blocked_url");
  assert.ok(result.content.at(-1).text.includes(INSUFFICIENT_EVIDENCE_NOTE));
});

test("AGT-123 caller cancellation still throws AbortError instead of degrading", async () => {
  const wrapped = createConversationResearchTools({
    tools: [fakeTool(SEARCH, async () => searchResult("ok"))],
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => wrapped[0].execute("call-cancel", { query: "x" }, controller.signal, undefined, {}),
    /abort/i,
  );
});

test("AGT-123 caller abort settles promptly even when the tool ignores the signal", async () => {
  // Regression guard: the timeout/abort race must settle from an explicit
  // ref'd timer and the caller signal, not from an unref'd `AbortSignal.timeout`.
  // A tool that ignores the signal must not keep the turn pending until the
  // (much larger) per-tool timeout elapses.
  const wrapped = createConversationResearchTools({
    tools: [fakeTool(SEARCH, () => new Promise(() => {}))],
    limits: { perToolTimeoutMs: 5_000 },
  });
  const controller = new AbortController();
  const started = Date.now();
  const pending = wrapped[0].execute("call-abort-late", { query: "x" }, controller.signal, undefined, {});
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(pending, /abort/i);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_000, `caller abort settled promptly (${elapsed}ms)`);
});

test("AGT-123 Ask adapter raises the tool turn budget to the agreed range", async () => {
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
  await adapter.run("question", { customTools: [fakeTool(SEARCH, async () => searchResult("ok"))] });
  assert.equal(calls[0].limits.maxTurns, ASK_RUNTIME_LIMITS.maxTurnsWithTools);
  assert.equal(ASK_RUNTIME_LIMITS.maxTurnsWithTools, 16);
  assert.ok(calls[0].limits.maxTurns >= 16);
  assert.equal(calls[0].limits.maxToolCalls, calls[0].limits.maxTurns);

  await adapter.run("plain", { customTools: [] });
  assert.equal(calls[1].limits.maxTurns, 1);
  assert.equal(ASK_RUNTIME_LIMITS.maxTurnsPlain, 1);
  assert.equal(calls[1].limits.maxToolCalls, undefined);
});

test("AGT-123 read_page rejects non-public URLs and private redirects", async (t) => {
  const cases = [
    ["file:///etc/passwd", "unsupported_scheme"],
    ["http://127.0.0.1/", "blocked_url"],
    ["http://10.0.0.1/", "blocked_url"],
    ["http://169.254.169.254/latest/meta-data/", "blocked_url"],
    ["http://[::1]/", "blocked_url"],
    ["http://metadata.google.internal/", "blocked_url"],
    ["http://0x7f000001/", "blocked_url"],
  ];
  for (const [url, code] of cases) {
    const { details } = await readPage(
      { url },
      { env: {}, retryTransient: false, limits: { requestTimeoutMs: 200 } },
    );
    assert.equal(details.status, "error", url);
    assert.equal(details.error.code, code, url);
  }

  const fixture = await startFixtureServer({
    "/jump": (_req, res) => sendRedirect(res, "http://10.0.0.1/secret"),
  });
  t.after(() => fixture.close());
  const { details } = await readPage(
    { url: `${fixture.url}/jump` },
    { allowLoopback: true, env: {}, retryTransient: false, limits: { requestTimeoutMs: 2_000 } },
  );
  assert.equal(details.status, "error");
  assert.equal(details.error.code, "blocked_url", "a redirect to a private address is refused");
});

test("AGT-123 read_page result through the conversation wrapper keeps a bounded structured summary", async (t) => {
  const paragraphs = Array.from(
    { length: 20 },
    (_, index) => `<p>Paragraph ${index + 1}. ${"Detailed release evidence and analysis. ".repeat(8)}</p>`,
  ).join("\n");
  const html = `<!doctype html><html><head>
<title>Conversation research article</title>
<meta property="og:site_name" content="Example Journal">
<meta property="article:published_time" content="2026-12-12T01:30:00Z">
</head><body><article><h1>Conversation research article</h1>${paragraphs}</article></body></html>`;
  const fixture = await startFixtureServer({ "/article": (_req, res) => sendHtml(res, html) });
  t.after(() => fixture.close());

  const wrapped = createConversationResearchTools({
    tools: [
      createReadPageTool({
        allowLoopback: true,
        env: {},
        retryTransient: false,
        limits: { requestTimeoutMs: 2_000 },
      }),
    ],
    limits: { maxResultChars: 2_000, perToolTimeoutMs: 5_000 },
  });
  const result = await wrapped[0].execute(
    "call-page",
    { url: `${fixture.url}/article` },
    undefined,
    undefined,
    {},
  );
  assert.equal(result.isError, false);
  const text = result.content[0].text;
  assert.ok(text.length <= 2_000);
  assert.match(text, /URL: http:\/\/127\.0\.0\.1:\d+\/article/);
  assert.match(text, /Title: Conversation research article/);
  assert.match(text, /dateConfidence=verified/);
  assert.ok(text.includes("</untrusted_web_content>"));
  assert.equal(result.details.dateConfidence, "verified");
});
