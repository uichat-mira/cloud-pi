#!/usr/bin/env node
/**
 * Reproducible local two-turn + cross-session memory demo (AGT-117).
 *
 * This script exercises the real conversation/memory/ask persistence modules and
 * the real conversation orchestration with a deterministic model double. It is
 * NOT evidence of a real provider run or of a deployed Cloud Auth ticket: it
 * proves the local multi-turn history, memory recall and delete semantics.
 *
 * Output is sanitized: run ids, an account hash, counts and token estimates only.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAskService } from "../../src/api/ask-service.mjs";
import { createConversationService } from "../../src/api/conversation-service.mjs";
import { createAskStore } from "../../src/ask/store.mjs";
import { createConversationStore } from "../../src/conversation/store.mjs";
import { createMemoryStore } from "../../src/memory/store.mjs";

const ACCOUNT = "demo-account";
const FIRST_FACT = "项目代号是蓝鲸";
const MEMORY_CONTENT = "用户项目代号是蓝鲸";

function hash(value) {
  return `sha256:${createHash("sha256").update(String(value)).digest("hex")}`;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDemoRuntime() {
  return {
    model: { providerId: "demo", modelId: "demo-echo" },
    async run(prompt, { onEvent } = {}) {
      let text = "ok";
      if (prompt.includes(MEMORY_CONTENT) || prompt.includes("蓝鲸")) text = "项目代号是蓝鲸";
      else if (prompt.includes("第一轮")) text = "已记住第一轮事实";
      onEvent?.({ type: "text_delta", delta: text });
      return {
        status: "succeeded",
        text,
        stopReason: "stop",
        durationMs: 1,
        usage: { input: 12, output: text.length },
      };
    },
  };
}

async function waitForAssistant(conversationStore, conversationId, count = 1, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { messages } = await conversationStore.readMessages(ACCOUNT, conversationId, { limit: 100 });
    const settled = messages.filter(
      (message) => message.role === "assistant" && ["done", "error", "cancelled"].includes(message.status),
    );
    if (settled.length >= count) return settled.at(-1);
    await delay(5);
  }
  throw new Error("assistant turn did not settle");
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt117-demo-"));
  const stateDir = join(dir, "state");
  try {
    const now = () => new Date();
    const askStore = createAskStore({ stateDir, now });
    const conversationStore = createConversationStore({ stateDir, now });
    const memoryStore = createMemoryStore({ stateDir, now });
    const ask = createAskService({ store: askStore, runtime: createDemoRuntime(), now, quota: false });
    const conversation = createConversationService({ conversationStore, memoryStore, ask, now });

    const conversationA = await conversation.createConversation({ title: "本地两轮演示" }, { accountId: ACCOUNT });
    const turn1 = await conversation.appendMessage(
      conversationA.conversationId,
      { content: `我的${FIRST_FACT}。这是第一轮。` },
      { accountId: ACCOUNT },
    );
    await waitForAssistant(conversationStore, conversationA.conversationId, 1);
    const turn2 = await conversation.appendMessage(
      conversationA.conversationId,
      { content: "我的项目代号是什么？" },
      { accountId: ACCOUNT },
    );
    const turn2Assistant = await waitForAssistant(conversationStore, conversationA.conversationId, 2);

    const turn1Events = await askStore.readEvents(ACCOUNT, turn1.runId, 1);
    const turn2Events = await askStore.readEvents(ACCOUNT, turn2.runId, 1);
    const turn2Meta = turn2Events.find((event) => event.type === "meta")?.data ?? {};
    const turn2PromptHasHistory = turn2Meta.contextTurns >= 1;
    const secondTurnSawFirst = turn2Assistant.content.includes("蓝鲸");

    const memory = await memoryStore.create({
      accountId: ACCOUNT,
      content: MEMORY_CONTENT,
      tags: ["项目"],
      sourceConversationId: conversationA.conversationId,
    });
    const conversationB = await conversation.createConversation({}, { accountId: ACCOUNT });
    const memoryTurn = await conversation.appendMessage(
      conversationB.conversationId,
      { content: "我的项目代号是什么？" },
      { accountId: ACCOUNT },
    );
    await waitForAssistant(conversationStore, conversationB.conversationId, 1);
    const memoryEvents = await askStore.readEvents(ACCOUNT, memoryTurn.runId, 1);
    const memoryMeta = memoryEvents.find((event) => event.type === "meta")?.data ?? {};
    const recalled = (memoryMeta.memoryIdsUsed ?? []).includes(memory.memoryId);

    const deleted = await conversation.deleteMemory(memory.memoryId, { accountId: ACCOUNT });
    const conversationC = await conversation.createConversation({}, { accountId: ACCOUNT });
    const afterDeleteTurn = await conversation.appendMessage(
      conversationC.conversationId,
      { content: "我的项目代号是什么？" },
      { accountId: ACCOUNT },
    );
    await waitForAssistant(conversationStore, conversationC.conversationId, 1);
    const afterDeleteEvents = await askStore.readEvents(ACCOUNT, afterDeleteTurn.runId, 1);
    const afterDeleteMeta = afterDeleteEvents.find((event) => event.type === "meta")?.data ?? {};

    process.stdout.write(
      `${JSON.stringify(
        {
          event: "conversation_memory_demo",
          accountIdHash: hash(ACCOUNT),
          turns: [
            {
              runId: turn1.runId,
              status: "done",
              contextTurns: turn1Events.find((event) => event.type === "meta")?.data?.contextTurns ?? 0,
              answerChars: turn2Assistant.content.length,
            },
            {
              runId: turn2.runId,
              status: "done",
              contextTurns: turn2Meta.contextTurns ?? 0,
              trimmed: turn2Meta.trimmed === true,
              memoryIdsUsed: turn2Meta.memoryIdsUsed ?? [],
              answerChars: turn2Assistant.content.length,
            },
            {
              runId: memoryTurn.runId,
              status: "done",
              contextTurns: memoryMeta.contextTurns ?? 0,
              memoryIdsUsed: memoryMeta.memoryIdsUsed ?? [],
            },
            {
              runId: afterDeleteTurn.runId,
              status: "done",
              memoryIdsUsed: afterDeleteMeta.memoryIdsUsed ?? [],
            },
          ],
          secondTurnSawFirstHistory: turn2PromptHasHistory && secondTurnSawFirst,
          memoryRecalledInNewConversation: recalled,
          memoryDeleted: deleted.deleted === true,
          memoryRecalledAfterDelete: (afterDeleteMeta.memoryIdsUsed ?? []).includes(memory.memoryId),
        },
        null,
        2,
      )}\n`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${JSON.stringify({ event: "conversation_memory_demo_failed", name: error?.name ?? "Error" })}\n`);
  process.exitCode = 1;
}
