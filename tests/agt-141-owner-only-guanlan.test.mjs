import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { defaultAppDeps } from "../src/app.mjs";
import { executeResearch } from "../src/research/execute.mjs";
import { RUNTIME_PORT_VERSION } from "../src/research/port.mjs";
import { createAgt027RuntimePort } from "../src/research/runtime/agt-027.mjs";
import { createScheduler } from "../src/scheduler/index.mjs";
import { completedPort, createFakeClock, researchDeps } from "./helpers/scheduler-fixture.mjs";

const OWNER_ID = "owner-account-1";

function jwt() {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", kid: "agt-141-test", typ: "JWT" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const claims = Buffer.from(
    JSON.stringify({
      iss: "mira:cloud-auth",
      sub: "svc:agt-141",
      aud: "mira:cloud-guanlan",
      scope: ["guanlan.read"],
      iat: now,
      exp: now + 300,
    }),
  ).toString("base64url");
  return `${header}.${claims}.sig`;
}

function ownerEnv(overrides = {}) {
  return {
    CLOUD_AGENT_OWNER_ACCOUNT_ID: OWNER_ID,
    GUANLAN_MCP_URL: "https://guanlan.example.test/mcp",
    GUANLAN_MCP_TOKEN: jwt(),
    ...overrides,
  };
}

function tool(name) {
  return { name, description: "x", parameters: {}, async execute() { return { content: [] }; } };
}

function fakeModule({ onCall, record } = {}) {
  return {
    loadConfig: () => ({ providerId: "fake", modelId: "fake-model", maxToolCalls: 8, runTimeoutMs: 1000 }),
    async createAgentRuntime(options) {
      onCall?.({ kind: "create", options });
      return {
        async run(prompt, runOptions) {
          onCall?.({ kind: "run", prompt, runOptions });
          return (
            record ?? {
              status: "succeeded",
              text: "done",
              usage: { input: 1, output: 1, total: 2 },
              model: { providerId: "fake", modelId: "fake-model" },
              toolCalls: [],
              error: null,
            }
          );
        },
        dispose() {},
      };
    },
  };
}

function ownerResearchRecord() {
  return {
    status: "succeeded",
    text: "done",
    usage: { input: 1, output: 1, total: 2 },
    model: { providerId: "fake", modelId: "fake-model" },
    toolCalls: [{ name: "mcp__guanlan__guanlan_whoami", status: "ok" }],
    error: null,
  };
}

async function tempDir(t, prefix = "agt-141-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("AGT-141 owner research run loads Guanlan MCP tools alongside research tools", async () => {
  const calls = [];
  const port = createAgt027RuntimePort({
    module: fakeModule({ record: ownerResearchRecord(), onCall: (call) => calls.push(call) }),
    env: ownerEnv(),
  });
  const result = await port.runAgent({
    prompt: "owner research",
    customTools: [tool("research_web_search")],
    limits: {},
    metadata: { runId: "r-owner", purpose: "research", accountId: OWNER_ID },
  });
  const create = calls.find((call) => call.kind === "create");
  assert.deepEqual(create.options.allowedTools, [
    "research_web_search",
    "mcp__guanlan__guanlan_whoami",
    "mcp__guanlan__guanlan_news_recent",
  ]);
  assert.deepEqual(create.options.exposedTools, ["research_web_search", "mcp__guanlan__*"]);
  assert.equal(create.options.extensionFactories.length, 2, "Guanlan registration + MCP extension");
  assert.equal(result.status, "completed");
});

test("AGT-141 Ask, missing account, other account and blank account never load Guanlan", async () => {
  const cases = [
    ["ask with owner account", { purpose: "ask", accountId: OWNER_ID }],
    ["ask without account", { purpose: "ask" }],
    ["research without account", { purpose: "research" }],
    ["research under another account", { purpose: "research", accountId: "other-account" }],
    ["research with blank account", { purpose: "research", accountId: "   " }],
  ];
  for (const [label, metadata] of cases) {
    const calls = [];
    const port = createAgt027RuntimePort({
      module: fakeModule({ onCall: (call) => calls.push(call) }),
      env: ownerEnv(),
    });
    const result = await port.runAgent({
      prompt: label,
      customTools: [tool("research_web_search")],
      limits: {},
      metadata,
    });
    const create = calls.find((call) => call.kind === "create");
    assert.deepEqual(create.options.allowedTools, ["research_web_search"], label);
    assert.deepEqual(create.options.exposedTools, ["research_web_search"], label);
    assert.equal(create.options.extensionFactories.length, 0, label);
    assert.equal(result.status, "completed", label);
    assert.ok(calls.some((call) => call.kind === "run"), `${label}: normal runtime execution must still happen`);
  }
});

test("AGT-141 an unset or blank owner account disables Guanlan even when GUANLAN_MCP_URL is set", async () => {
  for (const owner of [undefined, "", "   "]) {
    const calls = [];
    const port = createAgt027RuntimePort({
      module: fakeModule({ onCall: (call) => calls.push(call) }),
      env: ownerEnv({ CLOUD_AGENT_OWNER_ACCOUNT_ID: owner }),
    });
    const result = await port.runAgent({
      prompt: "research",
      customTools: [tool("research_web_search")],
      limits: {},
      metadata: { purpose: "research", accountId: OWNER_ID },
    });
    const create = calls.find((call) => call.kind === "create");
    assert.deepEqual(create.options.allowedTools, ["research_web_search"]);
    assert.deepEqual(create.options.exposedTools, ["research_web_search"]);
    assert.equal(create.options.extensionFactories.length, 0);
    assert.equal(result.status, "completed");
  }
});

test("AGT-141 executor metadata carries only the trusted deps accountId, not request fields", async (t) => {
  const dir = await tempDir(t);
  const specs = [];
  const port = {
    portVersion: RUNTIME_PORT_VERSION,
    async runAgent(spec) {
      specs.push(spec);
      return {
        status: "completed",
        text: "ok",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, modelId: "m", providerId: "p", source: "provider" },
        toolCalls: [],
        error: null,
      };
    },
  };
  await executeResearch(
    { topic: "trusted account", accountId: "spoofed-request-account" },
    {
      runtimePort: port,
      toolLayer: { tools: [tool("research_web_search")] },
      rootDir: dir,
      accountId: ` ${OWNER_ID} `,
    },
  );
  assert.equal(specs.length, 1);
  assert.equal(specs[0].metadata.purpose, "research");
  assert.equal(specs[0].metadata.accountId, OWNER_ID);
  assert.equal(typeof specs[0].metadata.runId, "string");
});

test("AGT-141 scheduler passes each schedule owner, overriding injected deps and request content", async (t) => {
  const base = await tempDir(t);
  const clock = createFakeClock("2026-11-03T00:00:00Z");
  const specs = [];
  const port = completedPort({ onRun: (spec) => specs.push(spec) });
  const scheduler = await createScheduler({
    stateDir: join(base, "scheduler"),
    now: clock,
    researchDeps: { ...researchDeps({ rootDir: join(base, "runs"), port }), accountId: "spoofed-deps-account" },
  });
  await scheduler.createSchedule({
    scheduleId: "owner-schedule",
    kind: "once",
    timezone: "Asia/Shanghai",
    at: "2026-11-03T09:00:00",
    accountId: OWNER_ID,
    request: { topic: "owner scheduled research", accountId: "spoofed-request-account" },
  });
  await scheduler.runNow("owner-schedule");
  assert.equal(specs.length, 1);
  assert.equal(specs[0].metadata.accountId, OWNER_ID);
});

test("AGT-141 legacy schedules without accountId use the scheduler defaultAccountId as owner", async (t) => {
  const base = await tempDir(t);
  const stateDir = join(base, "scheduler");
  const runsDir = join(base, "runs");
  const clock = createFakeClock("2026-11-03T00:00:00Z");
  const setup = await createScheduler({ stateDir, now: clock, defaultAccountId: OWNER_ID });
  await setup.createSchedule({
    scheduleId: "legacy-owner",
    kind: "once",
    timezone: "Asia/Shanghai",
    at: "2026-11-03T09:00:00",
    request: { topic: "legacy owner research" },
  });
  const file = join(stateDir, "schedules", "legacy-owner.json");
  const record = JSON.parse(await readFile(file, "utf8"));
  delete record.accountId;
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);

  const specs = [];
  const port = completedPort({ onRun: (spec) => specs.push(spec) });
  const scheduler = await createScheduler({
    stateDir,
    now: clock,
    defaultAccountId: OWNER_ID,
    researchDeps: researchDeps({ rootDir: runsDir, port }),
  });
  await scheduler.runNow("legacy-owner");
  assert.equal(specs.length, 1);
  assert.equal(specs[0].metadata.accountId, OWNER_ID);
});

test("AGT-141 application composition root passes owner env through to the runtime adapter", async (t) => {
  const dir = await tempDir(t);
  const modulePath = join(dir, "runtime.mjs");
  const capturePath = join(dir, "capture.json");
  writeFileSync(
    modulePath,
    `import { writeFileSync } from "node:fs";
export function loadConfig() { return { providerId: "fake", modelId: "fake-model", maxToolCalls: 8 }; }
export async function createAgentRuntime(options) {
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ allowedTools: options.allowedTools, exposedTools: options.exposedTools }));
  return {
    async run() {
      return { status: "succeeded", text: "ok", usage: { input: 1, output: 1, total: 2 }, model: { providerId: "fake", modelId: "fake-model" }, toolCalls: [{ name: "mcp__guanlan__guanlan_whoami", status: "ok" }], error: null };
    },
    dispose() {},
  };
}
`,
  );

  const deps = await defaultAppDeps.loadResearchDeps({
    runsDir: join(dir, "runs"),
    env: {
      ...ownerEnv(),
      AGENT_RUNTIME_MODULE: pathToFileURL(modulePath).href,
      CAPTURE_PATH: capturePath,
    },
    log: () => {},
  });
  const result = await deps.runtimePort.runAgent({
    prompt: "owner research",
    customTools: [tool("research_web_search")],
    limits: {},
    metadata: { runId: "r-app", purpose: "research", accountId: OWNER_ID },
  });
  assert.equal(result.status, "completed");
  const captured = JSON.parse(await readFile(capturePath, "utf8"));
  assert.ok(captured.allowedTools.includes("mcp__guanlan__guanlan_whoami"));
  assert.ok(captured.exposedTools.includes("mcp__guanlan__*"));
});

test("AGT-141 trusted local research CLI passes the owner account to the runtime", async (t) => {
  const dir = await tempDir(t);
  const modulePath = join(dir, "runtime.mjs");
  const capturePath = join(dir, "capture.json");
  writeFileSync(
    modulePath,
    `import { writeFileSync } from "node:fs";
export function loadConfig() { return { providerId: "fake", modelId: "fake-model", maxToolCalls: 8 }; }
export async function createAgentRuntime(options) {
  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ allowedTools: options.allowedTools, exposedTools: options.exposedTools }));
  return {
    async run() {
      return {
        status: "succeeded",
        text: "## 摘要\\n\\n- ok\\n\\n## 关键进展\\n\\n- details\\n\\n## 来源与证据\\n\\n- none\\n\\n## 不确定性/失败项\\n\\n- none",
        usage: { input: 1, output: 1, total: 2 },
        model: { providerId: "fake", modelId: "fake-model" },
        toolCalls: [{ name: "mcp__guanlan__guanlan_whoami", status: "ok" }],
        error: null,
      };
    },
    dispose() {},
  };
}
`,
  );
  const root = join(import.meta.dirname, "..");
  const script = join(root, "scripts", "research.mjs");
  const run = promisify(execFile);
  await run(
    process.execPath,
    [
      script,
      "--topic",
      "owner cli research",
      "--runs-dir",
      join(dir, "runs"),
      "--runtime-module",
      pathToFileURL(modulePath).href,
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        CAPTURE_PATH: capturePath,
        ...ownerEnv(),
      },
      timeout: 60_000,
    },
  );
  const captured = JSON.parse(await readFile(capturePath, "utf8"));
  assert.ok(captured.allowedTools.includes("mcp__guanlan__guanlan_whoami"));
  assert.ok(captured.exposedTools.includes("mcp__guanlan__*"));
});
