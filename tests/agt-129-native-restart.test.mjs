import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createCloudAgentApp, defaultAppDeps } from "../src/app.mjs";
import { fakeAppDeps } from "./helpers/app-fixture.mjs";
import {
  ACCOUNT_A, ACCOUNT_B, QQ_CREDENTIALS_A, WECHAT_CREDENTIALS_A,
  assertAccountIsolation, bindQr, createClock, createEchoRuntime, createFakeOctop,
} from "./helpers/octop-fixture.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const qq = { accountId: ACCOUNT_A, platform: "qq", externalUserId: QQ_CREDENTIALS_A.user_openid };
const wx = { accountId: ACCOUNT_B, platform: "wechat", externalUserId: WECHAT_CREDENTIALS_A.user_id };

async function boot(t, dir) {
  const h = { nativeTransport: createFakeOctop(createClock()), replies: [], starts: [] };
  const update = Promise.withResolvers();
  h.deliverWeChat = () => update.resolve({
    get_updates_buf: "consumed",
    msgs: [{ from_user_id: wx.externalUserId, item_list: [{ type: 1, text_item: { text: "hello-b" } }] }],
  });
  const app = createCloudAgentApp({
    env: {
      CLOUD_AGENT_CHANNELS: "none",
      CLOUD_AGENT_STATE_DIR: join(dir, "state"),
      RESEARCH_RUNS_DIR: join(dir, "runs"),
      CLOUD_AGENT_SHUTDOWN_TIMEOUT_MS: "1000",
    },
    deps: {
      ...fakeAppDeps(),
      createAskRuntime: createEchoRuntime,
      createModelRegistry: () => null,
      createNativeImTransport: () => h.nativeTransport,
      createNativeImChannelManager(options) {
        h.bindings = options.bindings;
        h.conversation = options.conversation;
        return defaultAppDeps.createNativeImChannelManager({
          ...options,
          reconcileIntervalMs: 0,
          pollIntervalMs: 5,
          qqBotFactory: ({ appId }) => ({
            on(event, fn) { if (event === "message") h.deliverQQ = fn; },
            async start() { h.starts.push(appId); },
            async stop() {},
            async sendText(target, text) { h.replies.push([target.targetId, text]); },
          }),
          weixinClientFactory: () => ({
            async getUpdates({ signal, getUpdatesBuf }) {
              if (!getUpdatesBuf) h.starts.push("wechat");
              const pending = getUpdatesBuf ? Promise.withResolvers() : update;
              signal.addEventListener("abort", () => pending.resolve({}), { once: true });
              return await pending.promise;
            },
            async sendText({ toUserId, text }) { h.replies.push([toUserId, text]); },
          }),
        });
      },
    },
  });
  addCleanupStop(t, () => app.stop());
  await app.start();
  h.app = app;
  return h;
}

async function exchange(t, h, turns) {
  assert.deepEqual(h.starts.toSorted(), [QQ_CREDENTIALS_A.app_id, "wechat"]);
  await h.deliverQQ(null, {
    kind: "c2c", senderId: qq.externalUserId, content: "hello-a",
    replyTarget: { scope: "c2c", targetId: qq.externalUserId },
  });
  h.deliverWeChat();
  await t.waitFor(() => assert.equal(h.replies.length, 2), { timeout: 5_000 });
  assert.deepEqual(h.replies, [[qq.externalUserId, "answer-for-a"], [wx.externalUserId, "answer-for-b"]]);
  const a = await h.bindings.resolveInbound(qq);
  const b = await h.bindings.resolveInbound(wx);
  await assertAccountIsolation(h, a, b, { accountA: ACCOUNT_A, accountB: ACCOUNT_B });
  for (const { accountId, conversationId } of [a, b]) {
    await t.waitFor(async () => {
      const thread = await h.conversation.getConversation(conversationId, { accountId });
      assert.equal(thread.turnCount, turns);
    }, { timeout: 5_000 });
  }
  return [a.conversationId, b.conversationId];
}

test("AGT-129 QQ and WeChat resume separate threads on native startup and stay unbound after restart", async (t) => {
  const dir = useTempDir(t, await mkdtemp(join(tmpdir(), "cloud-pi-native-restart-")));
  const first = await boot(t, dir);
  await bindQr(first, { ...qq, credentials: QQ_CREDENTIALS_A });
  await bindQr(first, { ...wx, credentials: WECHAT_CREDENTIALS_A });
  const ids = await exchange(t, first, 1);
  await first.app.stop();

  const restarted = await boot(t, dir);
  assert.deepEqual(await exchange(t, restarted, 2), ids);
  await restarted.bindings.unbind(qq);
  await restarted.bindings.unbind(wx);
  assert.equal(restarted.app.describe().im.nativeChannels, 0);
  await restarted.app.stop();

  const unbound = await boot(t, dir);
  assert.deepEqual(unbound.starts, []);
  assert.equal(unbound.app.describe().im.nativeChannels, 0);
  for (const { accountId, platform } of [qq, wx]) {
    assert.equal(await unbound.bindings.readCredentials(accountId, platform), null);
  }
});
