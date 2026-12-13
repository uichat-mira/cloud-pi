/**
 * AGT-107: the Ask service is assembled by the real composition root and every
 * request is scoped to the verified `x-cloud-account-id`, never an instance
 * constant.
 *
 * The loopback HTTP server, the AGT-102 store and the AGT-105 quota are the real
 * modules. Only the Agent Runtime port is a deterministic test double, injected
 * exactly where the process loads the real runtime.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCloudAgentApp, loadAppConfig } from "../src/app.mjs";
import { createManagementApi } from "../src/api/server.mjs";
import { fakeAppDeps } from "./helpers/app-fixture.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const ACCOUNT_HEADER = "x-cloud-account-id";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hash(accountId) {
  return `sha256:${createHash("sha256").update(accountId).digest("hex")}`;
}

/** Agent Runtime port double: prompts starting with "hold" stay in flight. */
function createHeldRuntimePort() {
  const held = [];
  return {
    portVersion: 1,
    async runAgent({ prompt, signal, onEvent }) {
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      if (prompt.startsWith("hold")) {
        onEvent?.({ type: "text_delta", delta: "h" });
        return await new Promise((resolve) => {
          held.push({ resolve });
          signal?.addEventListener(
            "abort",
            () => resolve({ status: "cancelled", text: "", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }),
            { once: true },
          );
        });
      }
      onEvent?.({ type: "text_delta", delta: "ok" });
      return { status: "completed", text: "ok", usage, toolCalls: [] };
    },
    get heldCount() {
      return held.length;
    },
    finishAll() {
      for (const entry of held.splice(0)) {
        entry.resolve({ status: "completed", text: "done", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      }
    },
  };
}

async function startApp(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt107-"));
  useTempDir(t, dir);

  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  const env = {
    CLOUD_AGENT_CHANNELS: "none",
    CLOUD_AGENT_STATE_DIR: stateDir,
    CLOUD_AGENT_API_PORT: "0",
    CLOUD_AGENT_TICK_INTERVAL_MS: "1000",
    CLOUD_AGENT_SHUTDOWN_TIMEOUT_MS: "500",
    RESEARCH_RUNS_DIR: runsDir,
  };
  const runtimePort = createHeldRuntimePort();
  const deps = {
    ...fakeAppDeps(),
    // Use the real loopback API and real Ask modules from the composition root.
    createManagementApi,
    loadResearchDeps: async () => ({ runtimePort, toolLayer: { tools: [] }, rootDir: runsDir }),
  };
  const app = createCloudAgentApp({
    env,
    baseDir: dir,
    config: loadAppConfig(env, { baseDir: dir }),
    deps,
    log: () => {},
  });
  await app.start();
  addCleanupStop(t, async () => {
    runtimePort.finishAll();
    await app.stop({ reason: "test" });
  });

  const base = app.api.address.url;

  async function request(method, path, { headers = {}, body } = {}) {
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(5_000) };
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetch(new URL(path, base), init);
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, body: json, text };
  }

  async function create(accountId, prompt) {
    const response = await request("POST", "/v1/ask", {
      headers: accountId === undefined ? {} : { [ACCOUNT_HEADER]: accountId },
      body: { prompt },
    });
    return response;
  }

  async function waitForStatus(accountId, runId, statuses, timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await request("GET", `/v1/ask/${runId}`, { headers: { [ACCOUNT_HEADER]: accountId } });
      if (statuses.includes(last.body?.data?.status)) return last;
      await delay(10);
    }
    throw new Error(`run ${runId} did not reach ${statuses.join("/")} (last=${last?.body?.data?.status})`);
  }

  return { app, stateDir, runtimePort, request, create, waitForStatus };
}

async function readMeta(harness, accountId, runId) {
  const response = await fetch(new URL(`/v1/ask/${runId}/events`, harness.app.api.address.url), {
    headers: { accept: "text/event-stream", [ACCOUNT_HEADER]: accountId },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const block = text.split("\n\n").find((entry) => /(^|\n)event: meta\n/.test(entry));
  assert.ok(block, "meta frame must be replayed");
  const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine.slice("data: ".length));
}

test("AGT-107 ask runs are persisted under the request account", async (t) => {
  const harness = await startApp(t);

  const created = await harness.create("acct_test_a", "hello");
  assert.equal(created.status, 202);
  const runId = created.body.data.runId;
  assert.match(runId, /^r-\d{8}T\d{6}-[a-z0-9]{6}$/);

  await harness.waitForStatus("acct_test_a", runId, ["done"]);

  const runDir = join(harness.stateDir, "ask", "acct_test_a", runId);
  assert.ok(existsSync(join(runDir, "run.json")), "run.json must be under the request account");
  assert.ok(existsSync(join(runDir, "events.jsonl")), "events.jsonl must be under the request account");

  const events = (await readFile(join(runDir, "events.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const meta = events.find((event) => event.type === "meta");
  assert.equal(meta.data.accountIdHash, hash("acct_test_a"));
});

test("AGT-107 another request account cannot read or stream the first account's run", async (t) => {
  const harness = await startApp(t);

  const created = await harness.create("acct_test_a", "private");
  assert.equal(created.status, 202);
  const runId = created.body.data.runId;
  await harness.waitForStatus("acct_test_a", runId, ["done"]);

  const read = await harness.request("GET", `/v1/ask/${runId}`, {
    headers: { [ACCOUNT_HEADER]: "acct_test_b" },
  });
  assert.equal(read.status, 404);
  assert.equal(read.body.error.code, "not_found");

  const stream = await harness.request("GET", `/v1/ask/${runId}/events`, {
    headers: { [ACCOUNT_HEADER]: "acct_test_b" },
  });
  assert.equal(stream.status, 404);
  assert.equal(stream.body.error.code, "not_found");

  const cancel = await harness.request("POST", `/v1/ask/${runId}/cancel`, {
    headers: { [ACCOUNT_HEADER]: "acct_test_b" },
  });
  assert.equal(cancel.status, 404);
});

test("AGT-107 a missing account header is rejected without creating a default run", async (t) => {
  const harness = await startApp(t);

  const missing = await harness.create(undefined, "no identity");
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, "invalid_request");
  assert.equal(existsSync(join(harness.stateDir, "ask", "local-owner")), false);

  const empty = await harness.create("", "empty identity");
  assert.equal(empty.status, 400);

  const invalid = await harness.create("acct with spaces", "invalid identity");
  assert.equal(invalid.status, 400);
  assert.equal(existsSync(join(harness.stateDir, "ask")), false, "no run directory may be written");
});

test("AGT-107 quota is per request account and one account cannot exhaust another", async (t) => {
  const harness = await startApp(t);

  const held = [];
  for (let index = 0; index < 3; index += 1) {
    const response = await harness.create("acct_test_a", `hold ${index}`);
    assert.equal(response.status, 202, JSON.stringify(response.body));
    held.push(response.body.data.runId);
  }

  const fourth = await harness.create("acct_test_a", "hold fourth");
  assert.equal(fourth.status, 429);
  assert.equal(fourth.body.error.code, "rate_limited");

  const other = await harness.create("acct_test_b", "hold other");
  assert.equal(other.status, 202, "another account must have its own concurrency slots");
  held.push(other.body.data.runId);

  const heldDeadline = Date.now() + 2_000;
  while (harness.runtimePort.heldCount < held.length && Date.now() < heldDeadline) await delay(10);
  assert.equal(harness.runtimePort.heldCount, held.length, "every accepted run must reach the shared runtime");

  harness.runtimePort.finishAll();
  for (const runId of held) {
    const account = runId === other.body.data.runId ? "acct_test_b" : "acct_test_a";
    await harness.waitForStatus(account, runId, ["done"]);
  }
});

test("AGT-107 meta accountIdHash follows the verified request account", async (t) => {
  const harness = await startApp(t);

  const a = await harness.create("acct_test_a", "hash a");
  const b = await harness.create("acct_test_b", "hash b");
  assert.equal(a.status, 202);
  assert.equal(b.status, 202);
  await harness.waitForStatus("acct_test_a", a.body.data.runId, ["done"]);
  await harness.waitForStatus("acct_test_b", b.body.data.runId, ["done"]);

  const metaA = await readMeta(harness, "acct_test_a", a.body.data.runId);
  const metaB = await readMeta(harness, "acct_test_b", b.body.data.runId);
  assert.equal(metaA.accountIdHash, hash("acct_test_a"));
  assert.equal(metaB.accountIdHash, hash("acct_test_b"));
  assert.notEqual(metaA.accountIdHash, metaB.accountIdHash);
});
