import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCloudAgentApp } from "../src/app.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createConversationDeliverySender } from "../src/delivery/conversation-sender.mjs";
import { createScheduler } from "../src/scheduler/scheduler.mjs";
import { fakeAppDeps } from "./helpers/app-fixture.mjs";
import { completedPort, createFakeClock, researchDeps } from "./helpers/scheduler-fixture.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

test("a real app restart delivers all three pending parts exactly once, including the conclusion", async (t) => {
  const stateDir = useTempDir(t, await mkdtemp(join(tmpdir(), "cloud-pi-delivery-")));
  const runsDir = join(stateDir, "runs");
  const now = createFakeClock("2026-12-13T00:00:00Z");
  const accountId = "acct_restart";
  const conversationStore = createConversationStore({ stateDir, env: {}, now });
  const { conversationId } = await conversationStore.createConversation({ accountId, title: "报告" });
  const scheduler = await createScheduler({
    stateDir: join(stateDir, "scheduler"),
    now,
    researchDeps: researchDeps({
      rootDir: runsDir, port: completedPort({ text: "## 摘要\n\n" + "研究".repeat(4595) + "最后结论" }),
    }),
  });
  addCleanupStop(t, () => scheduler.stop());
  const plan = await scheduler.createSchedule({
    accountId, name: "test", kind: "recurring", timezone: "Asia/Shanghai", cron: "*/5 * * * *",
    request: { topic: "restart delivery" }, deliveryTargets: [{ type: "conversation", id: conversationId }],
  });
  now.set(plan.nextRunAt);
  await scheduler.tick();
  await scheduler.stop();
  const { runId } = scheduler.getSchedule(plan.scheduleId).lastRun;
  const read = async () => (await conversationStore.readMessages(accountId, conversationId)).messages;
  assert.deepEqual(await read(), []);

  const env = {
    CLOUD_AGENT_CHANNELS: "none", CLOUD_AGENT_STATE_DIR: stateDir, RESEARCH_RUNS_DIR: runsDir, CLOUD_AGENT_API_PORT: "0",
  };
  const app = createCloudAgentApp({
    env, now, baseDir: stateDir,
    deps: {
      loadResearchDeps: async () => researchDeps({ rootDir: runsDir, port: completedPort() }),
      createManagementApi: fakeAppDeps().createManagementApi,
    },
  });
  addCleanupStop(t, () => app.stop());
  await app.start();
  await app.scheduler.settle();
  const delivery = await app.getRunDelivery(runId);
  assert.equal(delivery.deliveryStatus, "sent");
  const history = await read();
  assert.equal(history.length, 3);
  assert.deepEqual(delivery.targets[0].messageIds, history.map((m) => m.messageId));
  assert.equal(new Set(delivery.targets[0].messageIds).size, 3);
  assert.match(history.at(-1).content, /最后结论/);

  const send = createConversationDeliverySender({ conversationStore });
  const retry = (segmentIndex) => send({
    accountId, runId, receiveId: conversationId, receiveIdType: "conversation", segmentIndex,
    text: history[segmentIndex].content,
  });
  const repeated = await Promise.all([retry(1), retry(1), retry(0)]);
  assert.deepEqual(repeated.map((r) => r.messageId), [1, 1, 0].map((i) => history[i].messageId));
  assert.deepEqual(await read(), history);
  assert.equal((await conversationStore.getConversation(accountId, conversationId)).turnCount, 3);
});
