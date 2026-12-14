/**
 * AGT-137: images actually reach the model, end to end.
 *
 * The attachment store, conversation service, Ask service and the real Ask
 * runtime adapter are exercised together; only the Agent Runtime port is a
 * deterministic double, so the exact `ImageContent` blocks handed to
 * `runAgent()` are observable without a provider key or network call.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createAskRuntimeAdapter } from "../src/ask/runtime.mjs";
import { createAgt027RuntimePort } from "../src/research/runtime/agt-027.mjs";
import { useTempDir } from "./helpers/temp-app.mjs";
import {
  createVisionModelRegistry,
  createVisionStores,
  PNG_BASE64,
  PNG_BYTES,
  visionNow,
  waitForAskRun,
} from "./helpers/vision-fixture.mjs";

const ACCOUNT = "acct_vision_137";

function createRecordingPort() {
  const calls = [];
  return {
    calls,
    model: { providerId: "test", modelId: "vision-model" },
    async runAgent(spec) {
      calls.push(spec);
      spec.onEvent?.({ type: "text_delta", delta: "图里写着 AGT-137" });
      return {
        status: "completed",
        text: "图里写着 AGT-137",
        usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
        toolCalls: [],
      };
    },
  };
}

async function buildHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt137-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const now = visionNow;
  const { askStore, conversationStore, memoryStore, attachmentStore } = createVisionStores({
    stateDir,
    now,
  });
  const modelRegistry = createVisionModelRegistry();
  const port = createRecordingPort();
  const runtime = createAskRuntimeAdapter({ runtimePort: port });
  const ask = createAskService({ store: askStore, runtime, now, quota: false });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask,
    now,
    attachmentStore,
    modelRegistry,
  });
  return { askStore, attachmentStore, ask, conversation, port };
}

test("AGT-137 an uploaded image reaches runAgent as the same Pi image block", async (t) => {
  const h = await buildHarness(t);
  const conversation = await h.conversation.createConversation(
    { modelId: "vision" },
    { accountId: ACCOUNT },
  );
  const stored = await h.attachmentStore.createAttachment({
    accountId: ACCOUNT,
    conversationId: conversation.conversationId,
    kind: "image",
    mimeType: "image/png",
    data: PNG_BYTES,
    filename: "pixel.png",
  });

  const appended = await h.conversation.appendMessage(
    conversation.conversationId,
    { content: "图里写了什么", attachmentIds: [stored.attachmentId] },
    { accountId: ACCOUNT },
  );
  const run = await waitForAskRun(h.ask, appended.runId, { accountId: ACCOUNT });
  assert.equal(run.status, "done");
  assert.match(run.answer, /AGT-137/);

  assert.equal(h.port.calls.length, 1);
  assert.deepEqual(h.port.calls[0].images, [
    { type: "image", data: PNG_BASE64, mimeType: "image/png" },
  ]);

  const events = await h.askStore.readEvents(ACCOUNT, run.runId, 1);
  const meta = events.find((event) => event.type === "meta").data;
  assert.deepEqual(meta.attachmentIds, [stored.attachmentId]);
  assert.equal(meta.imageCount, 1);
});

test("AGT-137 a text-only model still refuses images without running the model", async (t) => {
  const h = await buildHarness(t);
  const conversation = await h.conversation.createConversation(
    { modelId: "text-only" },
    { accountId: ACCOUNT },
  );
  const stored = await h.attachmentStore.createAttachment({
    accountId: ACCOUNT,
    conversationId: conversation.conversationId,
    kind: "image",
    mimeType: "image/png",
    data: PNG_BYTES,
    filename: "pixel.png",
  });

  await assert.rejects(
    h.conversation.appendMessage(
      conversation.conversationId,
      { content: "看图", attachmentIds: [stored.attachmentId] },
      { accountId: ACCOUNT },
    ),
    (error) => error.status === 422 && /不支持图片/.test(error.message),
  );
  assert.equal(h.port.calls.length, 0, "the model must not run with the image dropped");
});

test("AGT-137 the Ask adapter rejects a malformed image block before dispatch", async () => {
  const port = createRecordingPort();
  const adapter = createAskRuntimeAdapter({ runtimePort: port });
  await assert.rejects(
    () => adapter.run("看图", { images: [{ type: "image", data: "not-base64", mimeType: "image/gif" }] }),
    (error) => error.code === "invalid_image",
  );
  assert.equal(port.calls.length, 0);
});

test("AGT-137 the AGT-027 port forwards image blocks into runtime.run", async () => {
  const runs = [];
  const module = {
    async createAgentRuntime() {
      return {
        async run(prompt, options) {
          runs.push({ prompt, options });
          return {
            status: "succeeded",
            text: "ok",
            usage: { input: 1, output: 1, total: 2 },
            toolCalls: [],
            model: {},
          };
        },
        dispose() {},
      };
    },
  };
  const port = createAgt027RuntimePort({ module, env: {} });
  const images = [{ type: "image", data: PNG_BASE64, mimeType: "image/jpeg" }];
  const model = {
    baseUrl: "https://vision.example.test/v1",
    apiKey: "sk-test-0123456789abcdef",
    modelId: "vision-model",
    api: "openai-completions",
    providerId: "test",
    contextWindow: 131072,
    maxOutputTokens: 4096,
    supportsVision: true,
  };
  const result = await port.runAgent({ systemPrompt: "sys", prompt: "图里写了什么", model, images });

  assert.equal(result.status, "completed");
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].options.images, images);
});

test("AGT-137 the AGT-027 port omits images for a text-only run", async () => {
  const runs = [];
  const module = {
    async createAgentRuntime() {
      return {
        async run(prompt, options) {
          runs.push({ prompt, options });
          return { status: "succeeded", text: "ok", usage: {}, toolCalls: [], model: {} };
        },
        dispose() {},
      };
    },
  };
  const port = createAgt027RuntimePort({ module, env: {} });
  await port.runAgent({ systemPrompt: "sys", prompt: "纯文本问题", images: [] });
  assert.equal(runs.length, 1);
  assert.equal("images" in runs[0].options, false);
});

test("AGT-137 the AGT-027 port forwards the registry vision flag into the runtime config", async () => {
  const created = [];
  const module = {
    async createAgentRuntime(options) {
      created.push(options);
      return {
        async run() {
          return { status: "succeeded", text: "ok", usage: {}, toolCalls: [], model: {} };
        },
        dispose() {},
      };
    },
  };
  const port = createAgt027RuntimePort({ module, env: {} });
  const images = [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }];
  const descriptor = {
    baseUrl: "https://vision.example.test/v1",
    apiKey: "sk-test-0123456789abcdef",
    modelId: "vision-model",
    api: "openai-completions",
    providerId: "test",
    contextWindow: 131072,
    maxOutputTokens: 4096,
  };

  await port.runAgent({ systemPrompt: "sys", prompt: "图里写了什么", model: { ...descriptor, supportsVision: true }, images });
  await port.runAgent({ systemPrompt: "sys", prompt: "纯文本问题", model: { ...descriptor, supportsVision: false } });

  assert.equal(created.length, 2);
  // A dropped flag makes Pi degrade the image to a "model does not support
  // images" note, which is how the attachment used to disappear.
  assert.equal(created[0].config.supportsVision, true);
  assert.equal(created[1].config.supportsVision, false);
});
