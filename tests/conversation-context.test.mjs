import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assembleConversationPrompt, estimateTokens } from "../src/conversation/context.mjs";
import { buildAskSystemPrompt } from "../src/ask/prompt.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { useTempDir } from "./helpers/temp-app.mjs";

test("recent turns share the remaining byte budget after instructions, current text and attachments", () => {
  const systemPrompt = buildAskSystemPrompt();
  const userContent = "问".repeat(4000);
  const history = Array.from({ length: 6 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user", content: "文字😀".repeat(900) + i,
  }));
  const cfg = {
    systemPrompt, history, userContent, attachmentText: "附件", memories: [{ memoryId: "m", content: "长".repeat(2000) }],
    options: { maxInputTokens: estimateTokens(systemPrompt) + 4100 },
  };
  const result = assembleConversationPrompt(cfg);
  assert.ok(result.trimmed);
  assert.equal(result.contextTurns, 2);
  assert.ok(result.estimatedInputTokens <= cfg.options.maxInputTokens);
  assert.equal(result.estimatedInputTokens, estimateTokens(result.prompt) + estimateTokens(systemPrompt));
  assert.ok(result.prompt.includes(userContent));
  assert.ok(result.prompt.endsWith("附件"));
  assert.deepEqual(result.memoryIdsUsed, []);
  assert.doesNotMatch(result.prompt, /�|You are Cloud Pi/);
  assert.match(systemPrompt, /烤派/);
  assert.doesNotMatch(systemPrompt, /见π/);
  assert.deepEqual(result, assembleConversationPrompt(cfg));
});

test("recall finds older Chinese terms without refreshing unrelated memories", async (t) => {
  const stateDir = useTempDir(t, await mkdtemp(join(tmpdir(), "cloud-pi-recall-")));
  const store = createMemoryStore({ stateDir });
  const accountId = "acct_recall";
  const first = await store.create({ accountId, content: "我周末去剧院看芭蕾舞", tags: [] });
  for (let i = 0; i < 12; i++) {
    await store.create({ accountId, content: "本周整理文档第" + i + "份", tags: [] });
  }
  const hits = await store.recall(accountId, "我在哪里看芭蕾舞？");
  assert.deepEqual(hits.map((hit) => hit.memoryId), [first.memoryId]);
  const before = await store.list(accountId);
  assert.deepEqual(await store.recall(accountId, "本周气温如何？"), []);
  assert.deepEqual(await store.list(accountId), before);
});
