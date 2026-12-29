import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCloudAgentApp, defaultAppDeps } from "../src/app.mjs";
import { startFeishuService } from "../src/channels/feishu/service.mjs";
import { createImBindingService } from "../src/im/bindings.mjs";
import { fakeAppDeps } from "./helpers/app-fixture.mjs";
import { textEvent } from "./helpers/feishu-events.mjs";
import { ACCOUNT_A, ACCOUNT_B, createEchoRuntime } from "./helpers/octop-fixture.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const user = { accountId: ACCOUNT_A, externalUserId: "ou_user_0001" };
const registration = { ...user, appId: "cli_test", appSecret: "offline-fixture" };

async function fixture(t) {
  const dir = useTempDir(t, await mkdtemp(join(tmpdir(), "cloud-pi-feishu-restart-")));
  const stateDir = join(dir, "state");
  const store = createImBindingService({ stateDir, env: {} });
  const boot = async ({ mode = "none", env = {}, connect } = {}) => {
    const h = { starts: [], replies: [], logs: [], stops: 0 };
    h.app = createCloudAgentApp({
      env: {
        CLOUD_AGENT_CHANNELS: mode, CLOUD_AGENT_STATE_DIR: stateDir, RESEARCH_RUNS_DIR: join(dir, "runs"),
        CLOUD_PI_MODEL_BASE_URL: "http://127.0.0.1:1/v1", CLOUD_PI_MODEL_API_KEY: "fixture", CLOUD_PI_MODEL_ID: "offline",
        CLOUD_AGENT_SHUTDOWN_TIMEOUT_MS: "1000", ...env,
      },
      log: (event) => h.logs.push(event),
      deps: {
        ...fakeAppDeps(),
        createAskRuntime: createEchoRuntime,
        createModelRegistry: () => null,
        createImBindingService(options) {
          h.bindings = defaultAppDeps.createImBindingService({
            ...options,
            async feishuRegisterApp(options) {
              options.onQRCodeReady({ url: "https://example.invalid/register", expireIn: 60 });
              return { client_id: registration.appId, client_secret: registration.appSecret, user_info: { open_id: user.externalUserId } };
            },
          });
          return h.bindings;
        },
        async startFeishu(options) {
          h.conversation = options.conversation;
          return await startFeishuService({
            ...options,
            createTransport({ config, onEvent }) {
              h.inbound = onEvent;
              return {
                async start() {
                  h.starts.push(config.appId);
                  await connect?.(config, h);
                  return { botOpenId: "ou_bot" };
                },
                getBotOpenId: () => "ou_bot",
                stop() { h.stops++; },
                async reply(id, text) { h.replies.push(text); },
                async send() {},
              };
            },
          });
        },
      },
    });
    addCleanupStop(t, () => h.app.stop());
    await h.app.start();
    return h;
  };
  return { boot, store, marker: join(store.root, "feishu-active.json") };
}

async function send(t, h, turnCount) {
  await h.inbound(textEvent({ eventId: "evt_" + turnCount, text: "hello-a" }));
  await t.waitFor(() => assert.deepEqual(h.replies, ["answer-for-a"]), { timeout: 5000 });
  const { conversationId } = await h.bindings.resolveInbound({ platform: "feishu", externalUserId: user.externalUserId });
  await t.waitFor(async () => {
    const thread = await h.conversation.getConversation(conversationId, { accountId: ACCOUNT_A });
    assert.equal(thread.turnCount, turnCount);
  }, { timeout: 5000 });
  return conversationId;
}

test("AGT-129 a QR registration survives --channels none, resumes its chat and stays disconnected after unbind", async (t) => {
  const { boot, marker } = await fixture(t);
  const first = await boot();
  assert.deepEqual(first.starts, []);
  const task = await first.bindings.startFeishuQr(user);
  await t.waitFor(async () => {
    const result = await first.bindings.getFeishuQr({ ...user, registrationId: task.registrationId });
    assert.equal(result.status, "success");
  }, { timeout: 5000 });
  const id = await send(t, first, 1);
  await first.app.stop();

  const next = await boot();
  assert.deepEqual(next.starts, [registration.appId]);
  assert.equal(next.app.describe().delivery.feishuSender, true);
  assert.equal(await send(t, next, 2), id);
  assert.equal((await stat(marker)).mode & 0o777, 0o600);
  assert.ok(!(await readFile(marker, "utf8")).includes(registration.appSecret));
  await next.bindings.unbind(user);
  assert.equal(next.stops, 1);
  assert.equal(next.app.describe().delivery.feishuSender, false);
  await next.app.stop();
  assert.deepEqual((await boot()).starts, []);
});

test("AGT-129 auto restores a unique legacy QR credential, but configured channels take precedence", async (t) => {
  const { boot, store, marker } = await fixture(t);
  await store.completeFeishuRegistration(registration);
  await rm(marker, { force: true });
  const restored = await boot({ mode: "auto" });
  assert.deepEqual(restored.starts, [registration.appId]);
  await restored.app.stop();
  const configured = await boot({ mode: "auto", env: { FEISHU_APP_ID: "cli_admin", FEISHU_APP_SECRET: "test-admin" } });
  assert.deepEqual(configured.starts, ["cli_admin"]);
  await configured.bindings.unbind(user);
  assert.equal(configured.stops, 0);
});

test("AGT-129 restore honors the selected bot, never revives a superseded bot or arbitrarily picks a legacy account", async (t) => {
  const { boot, store, marker } = await fixture(t);
  const second = { ...registration, accountId: ACCOUNT_B, externalUserId: "ou_second", appId: "cli_second" };
  await store.completeFeishuRegistration(registration);
  await store.completeFeishuRegistration(second);
  const current = await boot();
  assert.deepEqual(current.starts, [second.appId]);
  await current.bindings.unbind(second);
  await current.app.stop();
  const empty = await boot();
  assert.deepEqual(empty.starts, []);
  await empty.app.stop();
  await store.completeFeishuRegistration(second);
  await rm(marker, { force: true });
  assert.deepEqual((await boot()).starts, []);
});

test("AGT-129 invalid credentials, broken reverse mappings and corrupt selections do not start a socket", async (t) => {
  const { boot, store, marker } = await fixture(t);
  const path = join(store.root, "credentials", ACCOUNT_A, "feishu.json");
  for (const kind of ["account", "secret", "index", "selection", "stale"]) {
    await store.completeFeishuRegistration(registration);
    const creds = JSON.parse(await readFile(path, "utf8"));
    if (kind === "account") await writeFile(path, JSON.stringify({ ...creds, accountId: ACCOUNT_B }));
    if (kind === "secret") await writeFile(path, JSON.stringify({ ...creds, secret: "" }));
    if (kind === "index") await rm(join(store.root, "index"), { recursive: true });
    if (kind === "stale") await writeFile(marker, JSON.stringify({ accountId: ACCOUNT_A, bindingId: "stale", appId: registration.appId }));
    if (kind === "selection") await writeFile(marker, "{");
    const h = await boot();
    assert.deepEqual(h.starts, [], kind);
    assert.equal(h.app.phase, "running");
    await h.app.stop();
  }
});

test("AGT-129 failed Feishu recovery is isolated, redacted and retryable on the next boot", async (t) => {
  const { boot, store } = await fixture(t);
  await store.completeFeishuRegistration(registration);
  const broken = await boot({ connect: ({ appSecret }) => { throw new Error(appSecret); } });
  assert.equal(broken.app.phase, "running");
  assert.equal(broken.app.describe().delivery.feishuSender, false);
  assert.ok(broken.logs.some((row) => row.event === "feishu_restore_failed"));
  assert.ok(!JSON.stringify(broken.logs).includes(registration.appSecret));
  await broken.app.stop();
  assert.deepEqual((await boot()).starts, [registration.appId]);
});

test("AGT-129 unbind cancels a pending Feishu restore without waiting for the SDK or publishing a late sender", async (t) => {
  const { boot, store } = await fixture(t);
  await store.completeFeishuRegistration(registration);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const starting = boot({ connect: (_, h) => {
    entered.resolve(h);
    return release.promise;
  } });
  const h = await entered.promise;
  let unbound = false;
  try {
    const removal = h.bindings.unbind(user).then(() => { unbound = true; });
    await t.waitFor(() => assert.ok(unbound), { timeout: 2000 });
    await removal;
  } finally {
    release.resolve();
  }
  await starting;
  await t.waitFor(() => assert.equal(h.stops, 1), { timeout: 2000 });
  assert.ok(!h.logs.some((row) => row.event === "cloud_agent_channel_started" && row.channel === "feishu"));
  assert.equal(h.app.describe().delivery.feishuSender, false);
});

test("AGT-129 a credential readable by other users is not loaded", { skip: process.platform === "win32" }, async (t) => {
  const { boot, store } = await fixture(t);
  await store.completeFeishuRegistration(registration);
  await chmod(join(store.root, "credentials", ACCOUNT_A, "feishu.json"), 0o644);
  assert.deepEqual((await boot()).starts, []);
});

test("AGT-129 an unbind while replacing a draining socket prevents a second connection", async (t) => {
  const { boot, store } = await fixture(t);
  await store.completeFeishuRegistration(registration);
  const h = await boot();
  const draining = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const previous = h.app.channels.feishu;
  const stop = previous.stop;
  previous.stop = async () => {
    draining.resolve();
    await resume.promise;
    await stop();
  };
  await h.bindings.startFeishuQr(user);
  await draining.promise;
  const removal = h.bindings.unbind(user);
  try {
    await t.waitFor(async () => assert.equal(await h.bindings.getBinding(user), null), { timeout: 3000 });
  } finally {
    resume.resolve();
  }
  await removal;
  assert.deepEqual(h.starts, [registration.appId]);
  assert.equal(h.app.describe().delivery.feishuSender, false);
});
