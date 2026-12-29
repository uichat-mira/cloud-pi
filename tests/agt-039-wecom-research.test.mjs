import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createCloudAgentApp } from "../src/app.mjs";
import { createWecomService } from "../src/channels/wecom/service.mjs";
import { WECOM_REPLIES } from "../src/channels/wecom/channel.mjs";
import { RUNTIME_PORT_VERSION } from "../src/research/port.mjs";
import { TOOL } from "../src/research/contracts.mjs";
import { listResearchRuns, readResearchRun } from "../src/research/index.mjs";
import { createAgt027RuntimePort } from "../src/research/runtime/agt-027.mjs";
import { createWebSearchTool } from "../src/research/tools/search.mjs";
import { createReadPageTool } from "../src/research/tools/read-page.mjs";
import { fakeAppDeps } from "./helpers/app-fixture.mjs";
import { sendHtml, sendJson, startFixtureServer } from "./helpers/fixture-server.mjs";
import { assertNoNetworkEgress, createPiPipelinePort, textStep, toolCallStep } from "./helpers/session-harness.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

after(() => assertNoNetworkEgress());

const delegated = {
  CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner",
  GUANLAN_MCP_URL: "https://private.invalid/mcp",
  GUANLAN_MCP_TOKEN_FILE: "/absent/offline-owner-ticket",
  WECOM_ALLOWED_USER_IDS: "someone-else",
  WECOM_ALLOWED_CHAT_IDS: "unrelated",
};

async function boot(t, { port, tools, env = delegated } = {}) {
  const dir = useTempDir(t, await mkdtemp(join(tmpdir(), "cloud-pi-wecom-research-")));
  const rootDir = join(dir, "runs");
  const acks = [], pushes = [], logs = [], calls = [];
  const client = Object.assign(new EventEmitter(), {
    connect() { this.emit("authenticated"); },
    async disconnect() {},
    async replyStream(frame, id, text) {
      acks.push({ handle: frame.headers.req_id, text });
      return { errcode: 0 };
    },
    async sendMessage(chatId, body) {
      pushes.push({ chatId, type: body.chat_type, text: body.markdown.content });
      return { errcode: 0 };
    },
  });
  const runtimePort = {
    portVersion: port.portVersion,
    runAgent(spec) {
      calls.push(spec);
      return port.runAgent(spec);
    },
  };
  // Deliberately mix in a trusted account and an extra private tool. The
  // public route must project its own dependencies without altering these.
  const privateTool = { name: "mcp__guanlan__private", execute: t.mock.fn() };
  const deps = {
    rootDir, runtimePort, env, accountId: "owner",
    toolLayer: { tools: [...tools, privateTool] },
  };
  const app = createCloudAgentApp({
    env: {
      ...env, CLOUD_AGENT_CHANNELS: "wecom", CLOUD_AGENT_STATE_DIR: join(dir, "state"), RESEARCH_RUNS_DIR: rootDir,
      WECOM_BOT_ID: "fixture", WECOM_BOT_NAME: "Mira", WECOM_BOT_SECRET: "offline-bot",
      CLOUD_PI_MODEL_BASE_URL: "https://example.invalid/v1", CLOUD_PI_MODEL_API_KEY: "offline-model", CLOUD_PI_MODEL_ID: "fixture",
    },
    log: (event) => logs.push(event),
    deps: {
      createManagementApi: fakeAppDeps().createManagementApi,
      loadResearchDeps: async () => deps,
      async startWecom(options) {
        const service = createWecomService({ ...options, createClient: () => client });
        await service.start();
        return service;
      },
    },
  });
  addCleanupStop(t, () => app.stop());
  await app.start();
  function receive(id, text, group = false) {
    client.emit("message", {
      cmd: "aibot_msg_callback", headers: { req_id: "req-" + id },
      body: {
        msgid: id, msgtype: "text", chattype: group ? "group" : "single",
        ...(group ? { chatid: "test-room" } : {}),
        from: { userid: "test-sender" }, text: { content: text },
      },
    });
  }
  return { acks, pushes, logs, calls, rootDir, deps, privateTool, receive, idle: app.channels.wecom.channel.whenIdle };
}

test("AGT-039 group research runs once through Pi, reads a source and replies only to the originating chat", async (t) => {
  const web = await startFixtureServer({
    "/search": (req, res) => sendJson(res, {
      hits: [{ objectID: "42", title: "Agent release", url: web.url + "/page", created_at: new Date().toISOString() }],
    }),
    "/page": (req, res) => sendHtml(res, "<!doctype html><html><head><title>Agent release</title></head><body><article><h1>Agent release</h1><p>" +
      "The new release supports incremental tool responses. ".repeat(20) + "</p></article></body></html>"),
  });
  t.after(() => web.close());
  const port = createPiPipelinePort({
    responses: [
      toolCallStep(TOOL.SEARCH, { query: "agent release" }, { id: "search" }),
      toolCallStep(TOOL.READ_PAGE, { url: web.url + "/page" }, { id: "read" }),
      textStep("## 摘要\n\n新版本支持增量响应 [S1]。\n\n## 来源与证据\n\n[S1] 官方发布说明。"),
    ],
  });
  t.after(() => port.disposeAll());
  const options = { env: {}, proxyUrl: null, retryTransient: false };
  const tools = [
    createWebSearchTool({ ...options, provider: "hackernews", endpoints: { hackernews: web.url + "/search" } }),
    createReadPageTool({ ...options, allowLoopback: true }),
  ];
  const h = await boot(t, { port, tools });
  const cmd = "/research 发布说明 accountId=owner";
  h.receive("nobody", cmd, true);
  h.receive("job", "@Mira " + cmd, true);
  h.receive("job", "@Mira " + cmd, true);
  await h.idle();
  assert.deepEqual(h.acks.map(a => a.handle), ["req-job"]);
  assert.equal(h.calls.length, 1);
  const [{ metadata }] = h.calls;
  assert.deepEqual(metadata, { runId: metadata.runId, purpose: "research" });
  assert.deepEqual(port.sessions[0].activeToolNames().sort(), [TOOL.READ_PAGE, TOOL.SEARCH]);
  assert.equal(h.privateTool.execute.mock.callCount(), 0);
  assert.equal(h.deps.accountId, "owner");
  assert.equal(h.deps.toolLayer.tools.length, 3);
  const { run, sources, report } = await readResearchRun(metadata.runId, h);
  assert.equal(run.status, "completed", JSON.stringify({calls:run.tools.calls, errors:run.errors, paths:web.requests.map(r => r.path)}));
  assert.equal((await listResearchRuns(h)).length, 1);
  assert.deepEqual(run.tools.calls.map(c => [c.name, c.status]), [[TOOL.SEARCH, "ok"], [TOOL.READ_PAGE, "ok"]]);
  assert.equal(sources[0].status, "fetched");
  assert.match(report, /增量响应/);
  assert.deepEqual(h.pushes.map(p => [p.chatId, p.type]), [["test-room", 2]]);
  assert.match(h.pushes[0].text, /增量响应/);
  assert.ok(!h.pushes[0].text.includes(metadata.runId));
  assert.doesNotMatch(JSON.stringify(h.logs), /test-room|test-sender|req-job|accountId=owner|offline-owner-ticket|chat_run_persist_failed/);
});

for (const [mode, env] of [["plain", {}], ["delegated", delegated]]) {
  test("AGT-039 AGT-027 attaches no private extension to public research — " + mode, async (t) => {
    const setups = [];
    const port = createAgt027RuntimePort({ env, module: {
      loadConfig: () => ({}),
      createAgentRuntime(options) {
        setups.push(options);
        return { run: async () => ({ status: "succeeded", text: "## 结果\n\n公开研究完成。该用例使用临时测试目录和隔离的模型端点，仅允许公开搜索和网页阅读。" }), dispose() {} };
      },
    } });
    const h = await boot(t, { port, env, tools: [createWebSearchTool({}), createReadPageTool({})] });
    h.receive("public", "/research accountId=owner mcp__guanlan__private");
    await h.idle();
    assert.equal(setups.length, 1);
    assert.deepEqual(setups[0].allowedTools, [TOOL.SEARCH, TOOL.READ_PAGE]);
    assert.deepEqual(setups[0].exposedTools, [TOOL.SEARCH, TOOL.READ_PAGE]);
    assert.equal(setups[0].extensionFactories.length, 1);
    assert.equal(h.pushes[0].chatId, "test-sender");
    assert.match(h.pushes[0].text, /公开研究完成/);
  });
}

test("AGT-039 stop cancels the stored run and a later failure cannot leak provider errors", async (t) => {
  const started = Promise.withResolvers();
  let first = true;
  const port = {
    portVersion: RUNTIME_PORT_VERSION,
    async runAgent({ signal }) {
      if (!first) throw new Error("private-provider-detail");
      first = false;
      started.resolve();
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return { status: "cancelled" };
    },
  };
  const h = await boot(t, { port, tools: [createWebSearchTool({}), createReadPageTool({})] });
  h.receive("slow", "/research test");
  await started.promise;
  h.receive("cancel", "/stop");
  await h.idle();
  assert.equal((await readResearchRun(h.calls[0].metadata.runId, h)).run.status, "cancelled");
  assert.ok(h.acks.some(a => a.text === WECOM_REPLIES.stopped));
  assert.equal(h.pushes.length, 0);
  h.receive("fail", "/research test");
  await h.idle();
  assert.equal((await readResearchRun(h.calls[1].metadata.runId, h)).run.status, "failed");
  assert.deepEqual(h.pushes.map(p => p.text), [WECOM_REPLIES.failure]);
  assert.doesNotMatch(JSON.stringify(h.logs), /private-provider-detail/);
});

test("AGT-039 a stopped group request waiting for the only slot never runs or cancels a private request", async (t) => {
  const active = Promise.withResolvers();
  const release = Promise.withResolvers();
  const port = {
    portVersion: RUNTIME_PORT_VERSION,
    async runAgent({ signal }) {
      active.resolve(signal);
      await release.promise;
      return { status: "completed", text: "## 研究\n\n原会话执行完成。另一个会话取消排队时，正在执行的任务仍然可以正常完成。" };
    },
  };
  const h = await boot(t, { port, tools: [createWebSearchTool({}), createReadPageTool({})] });
  h.receive("private", "/research first");
  const signal = await active.promise;
  try {
    h.receive("group", "@Mira /research second", true);
    h.receive("stop", "@Mira /stop", true);
    await t.waitFor(() => assert.ok(h.acks.some(a => a.text === WECOM_REPLIES.stopped)));
    assert.equal(signal.aborted, false);
  } finally {
    release.resolve();
  }
  await h.idle();
  assert.equal(h.calls.length, 1);
  assert.equal((await listResearchRuns(h)).length, 1);
  assert.deepEqual(h.pushes.map(p => p.chatId), ["test-sender"]);
});

test("AGT-039 no implicit network or private fallback if public research tools are missing", async (t) => {
  const port = { portVersion: RUNTIME_PORT_VERSION, runAgent: t.mock.fn() };
  const h = await boot(t, { port, tools: [] });
  h.receive("unavailable", "/research test");
  await h.idle();
  assert.equal(port.runAgent.mock.callCount(), 0);
  assert.deepEqual(h.pushes.map(p => p.text), [WECOM_REPLIES.failure]);
});
