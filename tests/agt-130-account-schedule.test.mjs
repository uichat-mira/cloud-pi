/**
 * AGT-130: account-scoped schedules, Web-era isolation and result delivery.
 *
 * The real scheduler, research executor, run store, conversation store and
 * loopback HTTP server are used. Only the model/network runtime and research
 * tools are deterministic fixtures, and delivery to an external IM is never
 * claimed here (no IM binding is configured).
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { browserHeaders } from "./helpers/browser-session.mjs";
import { createManagementApi } from "../src/api/server.mjs";
import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createConversationDeliverySender } from "../src/delivery/conversation-sender.mjs";
import { createDeliveringScheduler } from "../src/delivery/scheduler.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createAccountScheduleService } from "../src/scheduler/account-service.mjs";
import { createScheduleCreateTool } from "../src/conversation/schedule-tool.mjs";
import { listResearchRuns } from "../src/research/index.mjs";
import {
  REPORT_TEXT,
  completedPort,
  createFakeClock,
  failedPort,
  researchDeps,
} from "./helpers/scheduler-fixture.mjs";

const ACCOUNT_A = "acct_sched_alice";
const ACCOUNT_B = "acct_sched_bob";
const PUBLIC_ORIGIN = "https://pi.6260381.xyz";

function createEchoRuntime() {
  return {
    model: { providerId: "fake", modelId: "fake-model" },
    async run(_prompt, { onEvent } = {}) {
      onEvent?.({ type: "text_delta", delta: "ok" });
      return {
        status: "succeeded",
        text: "ok",
        stopReason: "stop",
        durationMs: 1,
        usage: { input: 1, output: 1 },
      };
    },
  };
}

function browserSession() {
  return {
    async authenticate(headers) {
      const cookie = String(headers?.cookie ?? "");
      if (cookie.includes("cloud_pi_session=sid_a")) return { ok: true, accountId: ACCOUNT_A };
      if (cookie.includes("cloud_pi_session=sid_b")) return { ok: true, accountId: ACCOUNT_B };
      return { ok: false };
    },
  };
}

async function setup(t, { port = completedPort(), schedulerOptions = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt130-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = createFakeClock("2026-12-13T00:00:00Z");
  const stateDir = join(dir, "state");
  const runsDir = join(dir, "runs");
  const now = clock;

  const conversationStore = createConversationStore({ stateDir, env: {}, now });
  const memoryStore = createMemoryStore({ stateDir, env: {}, now });
  const ask = createAskService({
    store: createAskStore({ stateDir, env: {}, now }),
    runtime: createEchoRuntime(),
    now,
    quota: false,
    logger: { warn() {} },
  });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask,
    now,
    logger: { warn() {} },
  });

  const makeDelivering = async () => {
    const delivering = await createDeliveringScheduler({
      schedulerOptions: {
        stateDir: join(dir, "scheduler"),
        now,
        researchDeps: researchDeps({ rootDir: runsDir, port }),
        ...schedulerOptions,
      },
      delivery: {
        stateDir: join(dir, "delivery"),
        now,
        researchRunsDir: runsDir,
        senders: {
          conversation: createConversationDeliverySender({ conversationStore }),
        },
      },
    });
    const accountSchedules = createAccountScheduleService({
      scheduler: delivering.scheduler,
      conversation,
      now,
    });
    return { delivering, accountSchedules };
  };

  const first = await makeDelivering();
  const api = createManagementApi({
    scheduler: first.delivering.scheduler,
    accountSchedules: first.accountSchedules,
    getRunDelivery: first.delivering.getRunDelivery,
    runsDir,
    env: {},
    host: "127.0.0.1",
    port: 0,
    publicOrigin: PUBLIC_ORIGIN,
    browserSession: browserSession(),
    conversation,
    logger: { info() {}, warn() {} },
    shutdownTimeoutMs: 300,
  });
  const address = await api.start();
  t.after(() => api.stop().catch(() => {}));

  async function request(method, path, { sid, body, origin } = {}) {
    const headers = { accept: "application/json" };
    if (sid) Object.assign(headers, browserHeaders(sid));
    if (origin) headers.origin = origin;
    const init = { method, headers, signal: AbortSignal.timeout(10_000) };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await fetch(new URL(path, address.url), init);
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  }

  return {
    dir,
    clock,
    stateDir,
    runsDir,
    now,
    conversationStore,
    conversation,
    port,
    get delivering() {
      return first.delivering;
    },
    get accountSchedules() {
      return first.accountSchedules;
    },
    makeDelivering,
    request,
  };
}

function createInput(overrides = {}) {
  return {
    name: "每五分钟进展",
    kind: "recurring",
    timezone: "Asia/Shanghai",
    cron: "*/5 * * * *",
    request: { topic: "最近 48 小时 AI Agent 工程进展" },
    ...overrides,
  };
}

async function createViaApi(h, input = createInput(), sid = "sid_a") {
  const response = await h.request("POST", "/v1/schedules", {
    sid,
    origin: PUBLIC_ORIGIN,
    body: input,
  });
  assert.equal(response.status, 201, response.text);
  return response.body.data.schedule;
}

async function resultMessages(h, accountId) {
  const list = await h.conversation.listConversations({ limit: "50" }, { accountId });
  const target = list.conversations.find((item) => item.title === "定时任务");
  if (!target) return { conversation: null, messages: [] };
  const page = await h.conversation.listMessages(target.conversationId, { limit: "100" }, { accountId });
  return { conversation: target, messages: page.messages };
}

test("AGT-130 A/B isolation, automatic runs and conversation results", async (t) => {
  const h = await setup(t);
  const schedule = await createViaApi(h);
  assert.equal(schedule.accountId, undefined);
  assert.ok(schedule.deliveryTargets.some((target) => target.type === "conversation"));

  const listA = await h.request("GET", "/v1/schedules", { sid: "sid_a" });
  assert.equal(listA.status, 200);
  assert.deepEqual(listA.body.data.schedules.map((item) => item.scheduleId), [schedule.scheduleId]);

  const listB = await h.request("GET", "/v1/schedules", { sid: "sid_b" });
  assert.equal(listB.status, 200);
  assert.deepEqual(listB.body.data.schedules, []);

  const crossGet = await h.request("GET", `/v1/schedules/${schedule.scheduleId}`, { sid: "sid_b" });
  assert.equal(crossGet.status, 404);
  const crossDelete = await h.request("DELETE", `/v1/schedules/${schedule.scheduleId}`, {
    sid: "sid_b",
    origin: PUBLIC_ORIGIN,
  });
  assert.equal(crossDelete.status, 404);

  // First automatic run at the persisted next fire time.
  h.clock.set(schedule.nextRunAt);
  await h.delivering.scheduler.tick();
  let state = h.accountSchedules.get(ACCOUNT_A, schedule.scheduleId);
  assert.equal(state.stats.succeeded, 1);
  let result = await resultMessages(h, ACCOUNT_A);
  assert.equal(result.messages.length, 1);
  assert.match(result.messages[0].content, /定时研究执行完成/);
  assert.equal(result.messages[0].runId, state.lastRun.runId);
  const firstRunId = state.lastRun.runId;

  // Second automatic run five minutes later.
  h.clock.set(state.nextRunAt);
  await h.delivering.scheduler.tick();
  state = h.accountSchedules.get(ACCOUNT_A, schedule.scheduleId);
  assert.equal(state.stats.succeeded, 2);
  result = await resultMessages(h, ACCOUNT_A);
  assert.equal(result.messages.length, 2);
  assert.notEqual(state.lastRun.runId, firstRunId);
  assert.match(result.messages[1].content, /定时研究执行完成/);

  const resultB = await resultMessages(h, ACCOUNT_B);
  assert.deepEqual(resultB.messages, []);
  assert.equal(resultB.conversation, null);

  const runs = await listResearchRuns({ rootDir: h.runsDir });
  assert.equal(runs.length, 2);
  assert.deepEqual(
    runs.map((run) => run.runId).sort(),
    state.triggers.filter((trigger) => trigger.runId).map((trigger) => trigger.runId).sort(),
  );
});

test("AGT-130 pause/resume/delete and run-now act immediately, run-now once", async (t) => {
  const h = await setup(t);
  const schedule = await createViaApi(h);
  const id = schedule.scheduleId;

  const paused = await h.request("POST", `/v1/schedules/${id}/pause`, {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
  });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.data.schedule.status, "paused");

  h.clock.set(schedule.nextRunAt);
  await h.delivering.scheduler.tick();
  assert.equal((await listResearchRuns({ rootDir: h.runsDir })).length, 0, "paused plan must not auto-run");

  const ran = await h.request("POST", `/v1/schedules/${id}/run-now`, {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
  });
  assert.equal(ran.status, 200);
  assert.equal(ran.body.data.trigger.manual, true);
  assert.equal(ran.body.data.trigger.status, "succeeded");
  assert.equal((await listResearchRuns({ rootDir: h.runsDir })).length, 1);
  assert.equal((await resultMessages(h, ACCOUNT_A)).messages.length, 1);

  // A second tick while still paused must not create another run.
  await h.delivering.scheduler.tick();
  assert.equal((await listResearchRuns({ rootDir: h.runsDir })).length, 1);

  const enabled = await h.request("POST", `/v1/schedules/${id}/enable`, {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.data.schedule.status, "active");

  const deleted = await h.request("DELETE", `/v1/schedules/${id}`, {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
  });
  assert.equal(deleted.status, 200);
  const gone = await h.request("GET", `/v1/schedules/${id}`, { sid: "sid_a" });
  assert.equal(gone.status, 404);
});

test("AGT-130 restart keeps the plan and does not duplicate a completed run", async (t) => {
  const h = await setup(t);
  const schedule = await createViaApi(h);
  h.clock.set(schedule.nextRunAt);
  await h.delivering.scheduler.tick();
  assert.equal((await listResearchRuns({ rootDir: h.runsDir })).length, 1);
  assert.equal((await resultMessages(h, ACCOUNT_A)).messages.length, 1);

  await h.delivering.scheduler.stop({ abortActive: true });
  const restarted = await h.makeDelivering();
  const loaded = restarted.accountSchedules.get(ACCOUNT_A, schedule.scheduleId);
  assert.equal(loaded.stats.succeeded, 1);

  // Same clock, already-consumed occurrence: no replay.
  await restarted.delivering.scheduler.tick();
  assert.equal((await listResearchRuns({ rootDir: h.runsDir })).length, 1);
  assert.equal((await resultMessages(h, ACCOUNT_A)).messages.length, 1);

  // The next occurrence still runs once.
  h.clock.set(loaded.nextRunAt);
  await restarted.delivering.scheduler.tick();
  assert.equal((await listResearchRuns({ rootDir: h.runsDir })).length, 2);
  assert.equal((await resultMessages(h, ACCOUNT_A)).messages.length, 2);
});

test("AGT-130 consecutive failures auto-pause with a readable reason", async (t) => {
  const h = await setup(t, {
    port: failedPort(),
    schedulerOptions: { autoPauseAfterFailures: 2 },
  });
  const schedule = await createViaApi(h, createInput({
    cron: "0 9 * * *",
    name: "会失败的日报",
  }));

  h.clock.set(schedule.nextRunAt);
  await h.delivering.scheduler.tick();
  let state = h.accountSchedules.get(ACCOUNT_A, schedule.scheduleId);
  assert.equal(state.status, "active");
  assert.equal(state.failureStreak, 1);

  h.clock.set(state.nextRunAt);
  await h.delivering.scheduler.tick();
  state = h.accountSchedules.get(ACCOUNT_A, schedule.scheduleId);
  assert.equal(state.status, "paused");
  assert.equal(state.failureStreak, 2);
  assert.match(state.autoPauseReason, /连续 2 次执行失败/);

  const view = await h.request("GET", `/v1/schedules/${schedule.scheduleId}`, { sid: "sid_a" });
  assert.equal(view.body.data.schedule.status, "paused");
  assert.match(view.body.data.schedule.autoPauseReason, /连续 2 次执行失败/);
  assert.ok(view.body.data.schedule.lastRun.error);

  // Auto-paused means no further automatic execution.
  h.clock.set(state.nextRunAt);
  await h.delivering.scheduler.tick();
  assert.equal((await listResearchRuns({ rootDir: h.runsDir })).length, 2);
});

test("AGT-130 quota, min interval and token ceiling reject explicitly", async (t) => {
  const h = await setup(t, {
    schedulerOptions: {
      maxSchedulesPerAccount: 1,
      minIntervalMs: 120_000,
      maxTokensPerRun: 1_000,
    },
  });

  await createViaApi(h);
  const second = await h.request("POST", "/v1/schedules", {
    sid: "sid_a",
    origin: PUBLIC_ORIGIN,
    body: createInput({ name: "第二个" }),
  });
  assert.equal(second.status, 400);
  assert.match(second.body.error.message, /at most 1 schedules/);

  const tooFrequent = await h.request("POST", "/v1/schedules", {
    sid: "sid_b",
    origin: PUBLIC_ORIGIN,
    body: createInput({ cron: "* * * * *" }),
  });
  assert.equal(tooFrequent.status, 400);
  assert.match(tooFrequent.body.error.message, /at least 120 seconds/);

  const tooManyTokens = await h.request("POST", "/v1/schedules", {
    sid: "sid_b",
    origin: PUBLIC_ORIGIN,
    body: createInput({
      request: {
        topic: "token cap",
        limits: { maxTotalTokens: 5_000 },
      },
    }),
  });
  assert.equal(tooManyTokens.status, 400);
  assert.match(tooManyTokens.body.error.message, /maxTotalTokens/);

  // B still has its own quota even though A is full.
  const okForB = await h.request("POST", "/v1/schedules", {
    sid: "sid_b",
    origin: PUBLIC_ORIGIN,
    body: createInput({ name: "B 的计划" }),
  });
  assert.equal(okForB.status, 201, okForB.text);
  assert.equal(okForB.body.data.schedule.deliveryTargets[0].type, "conversation");
});

test("AGT-130 conversation tool creates a plan in the current owned conversation", async (t) => {
  const h = await setup(t);
  const conversation = await h.conversation.createConversation({ title: "计划来源" }, { accountId: ACCOUNT_A });
  const tool = createScheduleCreateTool({
    schedules: h.accountSchedules,
    accountId: ACCOUNT_A,
    conversationId: conversation.conversationId,
  });
  const result = await tool.execute("call-1", {
    topic: "每周 AI 工程进展",
    name: "每周一报",
    frequency: "weekly",
    weekday: "1",
    time: "09:00",
    timezone: "Asia/Shanghai",
  });
  assert.equal(result.isError, undefined);
  const scheduleId = result.details.scheduleId;
  assert.ok(scheduleId);
  const schedule = h.accountSchedules.get(ACCOUNT_A, scheduleId);
  assert.equal(schedule.kind, "recurring");
  assert.equal(schedule.cron, "0 9 * * 1");
  assert.deepEqual(
    schedule.deliveryTargets.map((target) => [target.type, target.id]),
    [["conversation", conversation.conversationId]],
  );

  // The same tool name from another account cannot create in A's conversation.
  const foreignTool = createScheduleCreateTool({
    schedules: h.accountSchedules,
    accountId: ACCOUNT_B,
    conversationId: conversation.conversationId,
  });
  const foreign = await foreignTool.execute("call-2", {
    topic: "越权",
    frequency: "daily",
    time: "09:00",
  });
  assert.equal(foreign.isError, true);
  assert.equal((h.accountSchedules.list(ACCOUNT_B)).length, 0);
});
