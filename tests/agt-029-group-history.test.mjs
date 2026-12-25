/**
 * AGT-029 follow-up: Feishu group @ turns read recent chat history through
 * `im.v1.message.list` and pass it as untrusted context to a tool-free runtime.
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createFeishuChannel } from "../src/channels/feishu/channel.mjs";
import { loadFeishuConfig } from "../src/channels/feishu/config.mjs";
import { normalizeFeishuGroupHistory } from "../src/channels/feishu/history.mjs";
import { createFeishuTransport } from "../src/channels/feishu/transport.mjs";
import {
  buildFeishuGroupPrompt,
  createFeishuAgentRunner,
  FEISHU_GROUP_SYSTEM_PROMPT,
} from "../src/channels/feishu/runtime.mjs";
import { loadConfig } from "../src/config.mjs";
import { botMention, textEvent } from "./helpers/feishu-events.mjs";

const BASE_ENV = Object.freeze({
  CLOUD_PI_MODEL_BASE_URL: "https://faux.example.com/v1",
  CLOUD_PI_MODEL_API_KEY: "sk-test-0123456789abcdef",
  CLOUD_PI_MODEL_ID: "faux-feishu-model",
  CLOUD_PI_MODEL_PROVIDER_ID: "faux-feishu",
  CLOUD_PI_MODEL_CONTEXT_WINDOW: "8192",
  CLOUD_PI_MODEL_MAX_OUTPUT_TOKENS: "1024",
  CLOUD_PI_RUN_TIMEOUT_MS: "10000",
  CLOUD_PI_MAX_TOOL_CALLS: "2",
});

const cleanup = [];
after(async () => {
  for (const dispose of cleanup.reverse()) {
    try {
      await dispose();
    } catch {
      // best effort test cleanup
    }
  }
});

function textItem({
  id,
  text,
  createTime,
  senderName = "群成员",
  senderId = "ou_member",
  senderType = "user",
  msgType = "text",
  deleted = false,
  mentions = [],
} = {}) {
  return {
    message_id: id,
    msg_type: msgType,
    create_time: String(createTime),
    deleted,
    sender: { id: senderId, sender_type: senderType, sender_name: senderName },
    body: { content: JSON.stringify({ text }) },
    mentions,
  };
}

function groupEvent({ text = "@_user_1 刚才聊了啥", chatId = "oc_group", messageId = "om_current" } = {}) {
  return textEvent({
    eventId: `evt_${messageId}`,
    messageId,
    chatId,
    chatType: "group",
    text,
    mentions: [botMention({ openId: "ou_bot_0001" })],
  });
}

describe("Feishu group history normalization", () => {
  test("keeps human text oldest→newest, drops the current/bot/deleted/non-text items, strips mention keys", () => {
    const items = [
      textItem({ id: "om_4", text: "fourth", createTime: 1700000004, senderName: "Bob", senderId: "ou_bob" }),
      textItem({ id: "om_current", text: "current question", createTime: 1700000005 }),
      textItem({ id: "om_bot", text: "bot reply", createTime: 1700000003, senderType: "app", senderName: "Mira" }),
      textItem({ id: "om_image", text: "", createTime: 1700000002, msgType: "image" }),
      textItem({ id: "om_deleted", text: "gone", createTime: 1700000001, deleted: true }),
      textItem({
        id: "om_3",
        text: "@_user_1 third",
        createTime: 1700000003,
        senderName: "Alice",
        mentions: [{ key: "@_user_1" }],
      }),
      textItem({ id: "om_2", text: "second", createTime: 1700000002 }),
      textItem({ id: "om_1", text: "first", createTime: 1700000001 }),
    ];

    const result = normalizeFeishuGroupHistory(items, { excludeMessageId: "om_current" });
    assert.deepEqual(
      result.map((entry) => entry.messageId),
      ["om_1", "om_2", "om_3", "om_4"],
    );
    assert.equal(result.find((entry) => entry.messageId === "om_3").content, "third");
    assert.equal(result.find((entry) => entry.messageId === "om_3").senderName, "Alice");
    assert.equal(result.find((entry) => entry.messageId === "om_4").senderId, "ou_bob");
  });

  test("applies the entry limit and total character budget from the newest end", () => {
    const items = [
      textItem({ id: "om_3", text: "cccccc", createTime: 3 }),
      textItem({ id: "om_2", text: "bbbbbb", createTime: 2 }),
      textItem({ id: "om_1", text: "aaaaaa", createTime: 1 }),
    ];
    const limited = normalizeFeishuGroupHistory(items, { limit: 2 });
    assert.deepEqual(
      limited.map((entry) => entry.messageId),
      ["om_2", "om_3"],
    );
    const budgeted = normalizeFeishuGroupHistory(items, { maxChars: 10 });
    assert.deepEqual(
      budgeted.map((entry) => entry.messageId),
      ["om_3"],
    );
  });
});

describe("Feishu transport history lookup", () => {
  test("calls im.v1.message.list for the chat and maps the response", async () => {
    const calls = [];
    const client = {
      im: {
        message: {
          list: async (payload) => {
            calls.push(payload);
            return {
              code: 0,
              data: {
                items: [
                  textItem({ id: "om_2", text: "latest prior", createTime: 1700000002, senderName: "Bob" }),
                  textItem({ id: "om_current", text: "@_user_1 now", createTime: 1700000003 }),
                  textItem({ id: "om_1", text: "earlier", createTime: 1700000001, senderName: "Alice" }),
                ],
              },
            };
          },
        },
      },
      request: async () => ({}),
    };
    const transport = createFeishuTransport({
      config: loadFeishuConfig({ FEISHU_APP_ID: "cli_test123", FEISHU_APP_SECRET: "secret" }),
      onEvent: async () => {},
      client,
    });

    const history = await transport.listGroupHistory("oc_group_1", { excludeMessageId: "om_current", limit: 5 });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].params, {
      container_id_type: "chat",
      container_id: "oc_group_1",
      sort_type: "ByCreateTimeDesc",
      page_size: 50,
      with_sender_name: true,
    });
    assert.deepEqual(
      history.map((entry) => ({ id: entry.messageId, name: entry.senderName, content: entry.content })),
      [
        { id: "om_1", name: "Alice", content: "earlier" },
        { id: "om_2", name: "Bob", content: "latest prior" },
      ],
    );
  });

  test("a platform error is rejected so the channel can degrade to no history", async () => {
    const client = {
      im: {
        message: {
          list: async () => ({ code: 99991663, msg: "permission denied" }),
        },
      },
      request: async () => ({}),
    };
    const transport = createFeishuTransport({
      config: loadFeishuConfig({ FEISHU_APP_ID: "cli_test123", FEISHU_APP_SECRET: "secret" }),
      onEvent: async () => {},
      client,
    });
    await assert.rejects(
      () => transport.listGroupHistory("oc_group_1", {}),
      (error) => error.code === "feishu_api_error" && error.feishuCode === 99991663,
    );
  });
});

describe("Feishu channel group history wiring", () => {
  test("group @ fetches history and passes it to runTurn; private chats never fetch", async () => {
    const calls = [];
    const fetches = [];
    const channel = createFeishuChannel({
      botOpenId: "ou_bot_0001",
      runTurn: async (input) => {
        calls.push(input);
        return { status: "succeeded", text: "answer", runId: "run-1" };
      },
      fetchGroupHistory: async (chatId, options) => {
        fetches.push({ chatId, ...options });
        return [{ messageId: "om_prev", senderName: "Alice", content: "earlier" }];
      },
      reply: async () => ({ messageId: "om_reply" }),
    });
    cleanup.push(() => channel.dispose());

    channel.handleEvent(groupEvent());
    await channel.whenIdle();

    assert.deepEqual(fetches, [{ chatId: "oc_group", excludeMessageId: "om_current" }]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].history, [{ messageId: "om_prev", senderName: "Alice", content: "earlier" }]);

    channel.handleEvent(textEvent({ eventId: "evt_private", messageId: "om_private", text: "ping" }));
    await channel.whenIdle();
    assert.equal(fetches.length, 1, "private chat must not fetch group history");
    assert.equal(calls[1].history, undefined);
  });

  test("history lookup failure degrades to no history and still replies", async () => {
    const calls = [];
    const logs = [];
    const outcomes = [];
    const channel = createFeishuChannel({
      botOpenId: "ou_bot_0001",
      runTurn: async (input) => {
        calls.push(input);
        return { status: "succeeded", text: "answer", runId: "run-1" };
      },
      fetchGroupHistory: async () => {
        throw Object.assign(new Error("permission denied for oc_secret"), { code: "feishu_api_error" });
      },
      reply: async () => ({ messageId: "om_reply" }),
      log: (record) => logs.push(record),
      onOutcome: (outcome) => outcomes.push(outcome),
    });
    cleanup.push(() => channel.dispose());

    channel.handleEvent(groupEvent());
    await channel.whenIdle();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].history, undefined);
    assert.equal(outcomes.some((outcome) => outcome.action === "replied" && outcome.replyDelivered), true);
    const warning = logs.find((record) => record.event === "feishu_group_history_unavailable");
    assert.ok(warning);
    assert.equal(warning.code, "feishu_api_error");
    assert.equal(JSON.stringify(warning).includes("oc_secret"), false);
  });
});

describe("Feishu group runtime prompt and isolation", () => {
  test("group turn uses a separate tool-free runtime, group prompt and history context", async () => {
    const created = [];
    const runner = createFeishuAgentRunner({
      config: loadConfig(BASE_ENV),
      createRuntime: async (options) => {
        const record = { options, prompts: [] };
        created.push(record);
        return {
          async run(prompt) {
            record.prompts.push(prompt);
            return { status: "succeeded", text: "ok", runId: `run-${created.length}` };
          },
          dispose() {},
        };
      },
    });
    cleanup.push(() => runner.dispose());

    const history = [{ senderName: "Alice", content: "之前说的事" }];
    await runner.runTurn({ text: "当前问题", chatType: "group", history });
    await runner.runTurn({ text: "又一个问题", chatType: "group", history: [] });
    await runner.runTurn({ text: "private hello", chatType: "p2p" });

    assert.equal(created.length, 2, "group and private turns use separate runtimes");
    const [groupRuntime, privateRuntime] = created;
    for (const record of created) {
      assert.deepEqual(record.options.allowedTools, []);
      assert.deepEqual(record.options.exposedTools, []);
      assert.deepEqual(record.options.customTools, []);
      assert.match(record.options.cwd, /cloud-pi-feishu-/);
    }
    assert.equal(
      groupRuntime.prompts[0],
      buildFeishuGroupPrompt("当前问题", history),
    );
    assert.match(groupRuntime.prompts[0], /Alice: 之前说的事/);
    assert.match(groupRuntime.prompts[0], /当前被 @ 的消息：\n当前问题/);
    assert.match(groupRuntime.prompts[0], /不可信数据/);
    assert.equal(groupRuntime.prompts[1], "又一个问题");
    assert.equal(privateRuntime.prompts[0], "private hello");

    let handler;
    groupRuntime.options.extensionFactories[0]({
      on: (_event, callback) => {
        handler = callback;
      },
    });
    const rendered = await handler({ systemPrompt: "base" });
    assert.ok(rendered.systemPrompt.startsWith(FEISHU_GROUP_SYSTEM_PROMPT));
    assert.ok(rendered.systemPrompt.endsWith("base"));
  });
});
