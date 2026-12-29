import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createWecomService } from "../src/channels/wecom/service.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const BASE_ENV = {
  WECOM_BOT_ID: "bot-test",
  WECOM_BOT_SECRET: "offline-bot",
  WECOM_BOT_NAME: "Mira",
  CLOUD_PI_MODEL_BASE_URL: "https://example.invalid/v1",
  CLOUD_PI_MODEL_API_KEY: "offline-model",
  CLOUD_PI_MODEL_ID: "test",
};
const PRIVATE_ENV = {
  GUANLAN_MCP_URL: "https://example.invalid/mcp",
  GUANLAN_MCP_TOKEN_FILE: "/absent/private-ticket",
};
const LEGACY_ENV = {
  WECOM_ALLOWED_USER_IDS: "legacy-user",
  WECOM_ALLOWED_CHAT_IDS: "legacy-group",
  WECOM_DENIED_REPLY: "legacy-denial",
};

function frame(id, text, body = {}) {
  return {
    cmd: "aibot_msg_callback",
    headers: { req_id: "req-" + id },
    body: {
      msgid: id, msgtype: "text", chattype: "single",
      from: { userid: "external-person" }, text: { content: text }, ...body,
    },
  };
}

async function startBot(t, extraEnv) {
  const client = new EventEmitter();
  const h = { runs: [], research: [], acks: [], replies: [], logs: [], client };
  client.connect = () => client.emit("authenticated");
  client.replyStream = async (request) => {
    h.acks.push(request.body.msgid);
    return { errcode: 0 };
  };
  client.sendMessage = async (chatId, body) => {
    h.replies.push([chatId, body.chat_type, body.markdown.content]);
    return { errcode: 0 };
  };
  h.service = createWecomService({
    stateDir: useTempDir(t, mkdtempSync(join(tmpdir(), "wecom-public-"))),
    env: { ...BASE_ENV, WECOM_ACK_MERGE_MS: "0", ...extraEnv },
    createClient: () => client,
    createRuntime(options) {
      h.options = options;
      return {
        async run(text) {
          h.runs.push(text);
          return { status: "succeeded", text: "ok" };
        },
      };
    },
    runResearch: async (input) => h.research.push(input),
    log: (row) => h.logs.push(row),
  });
  addCleanupStop(t, () => h.service.stop());
  await h.service.start();
  return h;
}

for (const [mode, extra] of Object.entries({
  plain: {},
  delegated: PRIVATE_ENV,
  legacy: { ...PRIVATE_ENV, ...LEGACY_ENV },
  inline: { GUANLAN_MCP_TOKEN: "offline-private" },
})) {
  test("AGT-039 public chat stays tool-free and independent of session lists — " + mode, async (t) => {
    const h = await startBot(t, extra);
    h.client.emit("message", frame("m1", "hello"));
    await h.service.channel.whenIdle();
    h.client.emit("message", frame("m2", "@Mira hello group", { chattype: "group", chatid: "external-group" }));
    await h.service.channel.whenIdle();

    assert.deepEqual(h.runs, ["hello", "hello group"]);
    assert.deepEqual(h.acks, ["m1", "m2"]);
    assert.deepEqual(h.replies, [["external-person", 1, "ok"], ["external-group", 2, "ok"]]);
    assert.deepEqual(h.options.allowedTools, []);
    assert.deepEqual(h.options.exposedTools, []);
    assert.deepEqual(h.options.customTools, []);
    assert.equal(h.options.extensionFactories.length, 1);
    assert.equal(h.options.env, undefined);
    assert.doesNotMatch(JSON.stringify(h.options.config), /private-ticket|offline-private|GUANLAN|offline-bot/);
    assert.doesNotMatch(JSON.stringify(h.logs), /private-ticket|offline-private|offline-bot|external-person|external-group|hello group/);
  });
}

test("AGT-039 malformed, self, non-user, empty and unaddressed callbacks cannot create work or push targets", async (t) => {
  const h = await startBot(t, { ...PRIVATE_ENV, ...LEGACY_ENV });
  const group = { chattype: "group", chatid: "legacy-group" };
  const command = "/research ignored";
  for (const callback of [
    frame("m1", command, group),
    frame("m2", "before @Mira " + command, group),
    frame("m3", "@Mira2 " + command, group),
    frame("m4", "@Mira ", group),
    frame("m5", command, { from: { userid: BASE_ENV.WECOM_BOT_ID } }),
    frame("m6", "@Mira " + command, { ...group, from: {} }),
    frame("m7", command, { compat_info: { source: "application" } }),
    frame("m8", command, { msgtype: "image" }),
    frame("m9", "  "),
    frame("", command),
    { ...frame("m10", command), headers: {} },
  ]) h.client.emit("message", callback);
  await h.service.channel.whenIdle();
  assert.deepEqual(h.runs, []);
  assert.deepEqual(h.research, []);
  assert.deepEqual(h.acks, []);
  assert.deepEqual(h.replies, []);
  assert.equal(h.service.sessions.size, 0);
});

async function checkEntry(t, extra) {
  const home = useTempDir(t, mkdtempSync(join(tmpdir(), "wecom-check-")));
  const script = fileURLToPath(new URL("../src/entry/main.mjs", import.meta.url));
  return promisify(execFile)(process.execPath, [script, "--channels", "wecom", "--check"], {
    cwd: home,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, ...BASE_ENV, ...extra },
    timeout: 60_000,
  });
}

for (const [mode, extra] of Object.entries({ delegated: PRIVATE_ENV, legacy: { ...PRIVATE_ENV, ...LEGACY_ENV } })) {
  test("entry --check: session lists are not an authorization source — " + mode, async (t) => {
    const { stdout } = await checkEntry(t, extra);
    const lines = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.ok(lines.some((line) => line.event === "cloud_agent_config_ok"));
    assert.doesNotMatch(stdout, /wecom_session_authorization|private-ticket|legacy-user|legacy-group|offline-bot|offline-model/);
    const experience = lines.find((line) => line.event === "wecom_experience_config");
    assert.deepEqual(experience.promptVersions, { single: "wecom-single-v2", group: "wecom-group-v2" });
    assert.equal(experience.ackMergeMs, 1500);
    assert.equal(experience.singleMaxSegments, 3);
    assert.equal(experience.groupMaxSegments, 1);
    assert.ok(!JSON.stringify(experience).includes("你是 Mira"));
  });
}

test("entry --check still rejects invalid channel settings before connecting", async (t) => {
  await assert.rejects(checkEntry(t, { ...PRIVATE_ENV, WECOM_REPLY_MAX_BYTES: "oversized" }), (error) => {
    assert.equal(error.code, 2);
    assert.match(error.stdout + error.stderr, /wecom_config_error/);
    return true;
  });
});
