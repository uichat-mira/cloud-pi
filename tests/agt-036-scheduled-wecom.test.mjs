import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCloudAgentApp } from "../src/app.mjs";
import { createWecomService } from "../src/channels/wecom/service.mjs";
import { DELIVERY_ERROR, segmentUuid } from "../src/delivery/index.mjs";
import { readResearchRun } from "../src/research/index.mjs";
import { fakeAppDeps } from "./helpers/app-fixture.mjs";
import { fakeSendMessage } from "./helpers/delivery-fixture.mjs";
import { completedPort, createFakeClock, researchDeps } from "./helpers/scheduler-fixture.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const feishuTarget = { type: "open_id", id: "ou_personal1" };
const scheduleId = "wecom-morning";

// Each boot constructs new services. Only the virtual clock, disk and external
// observations survive. In particular, no session registry is shared on restart.
async function fixture(t) {
  const dir = useTempDir(t, await mkdtemp(join(tmpdir(), "cloud-pi-wecom-due-")));
  const runsDir = join(dir, "runs");
  const now = createFakeClock("2026-11-04T00:59:00Z");
  const feishu = fakeSendMessage();
  const pushes = [];
  const replies = [];
  const onRun = t.mock.fn();
  const port = completedPort({ onRun });
  async function boot() {
    const client = Object.assign(new EventEmitter(), {
      connect() { this.emit("authenticated"); },
      async disconnect() {},
      async replyStream(frame) {
        replies.push(frame.headers.req_id);
        return { errcode: 0 };
      },
      async sendMessage(chatId, body) {
        pushes.push({ chatId, body });
        return { errcode: 0 };
      },
    });
    const { createManagementApi } = fakeAppDeps();
    const app = createCloudAgentApp({
      now,
      env: {
        CLOUD_AGENT_CHANNELS: "feishu,wecom",
        CLOUD_AGENT_STATE_DIR: join(dir, "state"),
        RESEARCH_RUNS_DIR: runsDir,
        CLOUD_AGENT_TICK_INTERVAL_MS: "60000",
        WECOM_BOT_ID: "fixture", WECOM_BOT_SECRET: "fixture", WECOM_BOT_NAME: "Mira",
        WECOM_ACK_MERGE_MS: "0",
        FEISHU_APP_ID: "cli_fixture", FEISHU_APP_SECRET: "fixture",
      },
      deps: {
        createManagementApi,
        loadResearchDeps: async () => researchDeps({ rootDir: runsDir, port }),
        startFeishu: async () => ({ transport: { send: feishu.sendMessage }, async stop() {} }),
        async startWecom(options) {
          const service = createWecomService({
            ...options,
            createClient: () => client,
            modelConfig: { fake: true },
            createRuntime: () => ({ run: async () => ({ status: "succeeded", text: "ready" }) }),
          });
          await service.start();
          return service;
        },
      },
    });
    addCleanupStop(t, () => app.stop());
    await app.start();
    await app.scheduler.settle();
    return { app, client };
  }
  return { boot, now, pushes, replies, feishu, runsDir, onRun };
}

async function scheduleDue(h, app, target) {
  await app.scheduler.createSchedule({
    scheduleId, kind: "recurring", cron: "0 9 * * *", timezone: "Asia/Shanghai",
    request: { topic: "定时研究投递测试" },
    deliveryTargets: [target, feishuTarget],
  });
  assert.deepEqual((await app.scheduler.tick()).triggered, []);
  h.now.set("2026-11-04T01:00:00Z");
  const { triggered } = await app.scheduler.tick();
  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].status, "succeeded");
  assert.equal(triggered[0].researchStatus, "completed");
  return triggered[0];
}

for (const [type, id, chatType, wireType] of [
  ["wecom_user", "employee01", "single", 1],
  ["wecom_chat", "wr_team01", "group", 2],
]) {
  test(`AGT-036 due research reaches ${type} and Feishu once per target across replay and restart`, async (t) => {
    const h = await fixture(t);
    const { app, client } = await h.boot();
    // A real callback through the service must establish the route before a push.
    client.emit("message", {
      cmd: "aibot_msg_callback", headers: { req_id: "req-1" },
      body: {
        msgid: "msg-1", msgtype: "text", chattype: chatType,
        from: { userid: "employee01" },
        ...(chatType === "group" ? { chatid: id } : {}),
        text: { content: chatType === "group" ? "@Mira hello" : "hello" },
      },
    });
    await app.channels.wecom.channel.whenIdle();
    assert.deepEqual(h.replies, ["req-1"]);
    assert.equal(h.pushes.length, 1);
    assert.equal(h.pushes.shift().body.markdown.content, "ready");

    const trigger = await scheduleDue(h, app, { type, id });
    const { runId } = trigger;
    const { report } = await readResearchRun(runId, { rootDir: h.runsDir });
    assert.match(report, /## 摘要/);
    const records = await app.coordinator.listRecords(runId);
    assert.equal(records.length, 2);
    const wecom = records.find((r) => r.destination.type === type);
    assert.equal(wecom.deliveryKey, `${runId}#${type}:${id}`);
    assert.equal(wecom.dedupeKey, trigger.dedupeKey);
    assert.equal(wecom.scheduleId, scheduleId);
    assert.equal(wecom.status, "sent");
    assert.equal(wecom.attempts, 1);
    assert.equal(wecom.segmentsSent.length, 1);
    assert.equal(wecom.segmentsSent[0].messageId, segmentUuid(wecom.deliveryKey, 0));
    assert.deepEqual(wecom.segmentsSent[0].ack, { errcode: 0 });
    assert.equal(records.find((r) => r.destination.type === "open_id").messageId, "om_0001");

    const schedule = app.scheduler.getSchedule(scheduleId);
    await app.coordinator.deliverTrigger({ schedule, trigger });
    await app.stop();
    const { app: restarted } = await h.boot();
    assert.deepEqual((await restarted.scheduler.tick()).triggered, []);
    assert.deepEqual(await restarted.coordinator.listRecords(runId), records);
    assert.equal(restarted.scheduler.getSchedule(scheduleId).stats.succeeded, 1);
    assert.equal(h.onRun.mock.callCount(), 1);
    assert.equal(h.pushes.length, 1);
    assert.equal(h.pushes[0].chatId, id);
    assert.equal(h.pushes[0].body.chat_type, wireType);
    assert.equal(h.pushes[0].body.msgtype, "markdown");
    assert.ok(h.pushes[0].body.markdown.content.includes(runId));
    assert.match(h.pushes[0].body.markdown.content, /## 摘要/);
    assert.equal(h.feishu.calls.length, 1);
    assert.equal(h.feishu.calls[0].receiveIdType, feishuTarget.type);
    assert.equal(h.feishu.calls[0].receiveId, feishuTarget.id);
    assert.ok(h.feishu.calls[0].text.includes(runId));
    assert.deepEqual(h.replies, ["req-1"], "a scheduled push must not reuse a callback handle");
  });
}

test("AGT-036 a known user does not authorize a group push with the same id or block Feishu", async (t) => {
  const h = await fixture(t);
  const { app } = await h.boot();
  app.channels.wecom.sessions.record({ chatId: "employee01", chatType: "single" });
  const { runId } = await scheduleDue(h, app, { type: "wecom_chat", id: "employee01" });
  const result = await app.getRunDelivery(runId);
  assert.equal(result.deliveryStatus, "partial");
  assert.equal(result.targets.find((r) => r.destination.type === "wecom_chat").lastError.code, DELIVERY_ERROR.SESSION_UNKNOWN);
  assert.equal(h.pushes.length, 0);
  assert.deepEqual(h.feishu.calls.map((c) => c.receiveId), [feishuTarget.id]);
  assert.equal(app.scheduler.getSchedule(scheduleId).lastRun.status, "succeeded");
});
