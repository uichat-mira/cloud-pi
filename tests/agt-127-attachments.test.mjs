/**
 * AGT-127: conversation attachments (images + text files).
 *
 * The HTTP server, multipart boundary parser, conversation/attachment stores,
 * model registry and Ask service are real. Only the model runtime is a
 * deterministic double, so image blocks and assembled prompts are observable
 * without a provider key or network call.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createManagementApi } from "../src/api/server.mjs";
import { createOwnerGateway, loadOwnerGatewayConfig } from "../src/api/owner-gateway.mjs";
import { createAskStore } from "../src/ask/store.mjs";
import {
  ATTACHMENT_LIMITS,
  createAttachmentStore,
} from "../src/conversation/attachments.mjs";
import { createConversationStore } from "../src/conversation/store.mjs";
import { createMemoryStore } from "../src/memory/store.mjs";
import { createModelRegistry } from "../src/models/registry.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const NOW_MS = Date.parse("2026-12-13T06:00:00.000Z");
const ACCOUNT_A = "acct_attach_a";
const ACCOUNT_B = "acct_attach_b";
const TOKENS = new Map([
  ["a.a.accta", ACCOUNT_A],
  ["a.a.acctb", ACCOUNT_B],
]);

const REGISTRY = {
  defaultModelId: "vision",
  models: [
    {
      id: "vision",
      name: "Vision",
      provider: "test",
      modelId: "vision-model",
      baseUrl: "https://models.example.test/v1",
      apiKey: "test-key-vision",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      supportsVision: true,
      enabled: true,
    },
    {
      id: "text-only",
      name: "Text only",
      provider: "test",
      modelId: "text-model",
      baseUrl: "https://models.example.test/v1",
      apiKey: "test-key-vision",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      supportsVision: false,
      enabled: true,
    },
  ],
};

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

function createFakeInstanceAuth() {
  return {
    async authenticate(authorization) {
      const token = String(authorization ?? "").replace(/^Bearer\s+/i, "");
      const accountId = TOKENS.get(token);
      return accountId ? { ok: true, accountId } : { ok: false, status: 401 };
    },
  };
}

function createFakeRuntime() {
  const calls = [];
  const imagesSeen = [];
  return {
    calls,
    imagesSeen,
    model: { providerId: "fake", modelId: "fake-runtime" },
    async run(prompt, { images, onEvent, customTools } = {}) {
      calls.push({ prompt, toolNames: (customTools ?? []).map((tool) => tool.name) });
      imagesSeen.push(images ?? []);
      const text = images?.length > 0 ? "image-answer" : "text-answer";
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

function multipart({ filename, contentType, data, field = "file" }) {
  const boundary = "----cloudpi-agt127-boundary";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
    `Content-Type: ${contentType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([head, data, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function harness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt127-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const now = () => new Date(NOW_MS);
  const logs = [];
  const logger = {
    info(message) { logs.push(String(message)); },
    warn(message) { logs.push(String(message)); },
  };

  const askStore = createAskStore({ stateDir, env: {}, now });
  const conversationStore = createConversationStore({ stateDir, env: {}, now });
  const memoryStore = createMemoryStore({ stateDir, env: {}, now });
  const attachmentStore = createAttachmentStore({ stateDir, env: {}, now });
  const modelRegistry = createModelRegistry({ env: {}, document: REGISTRY });
  const runtime = createFakeRuntime();
  const askService = createAskService({ store: askStore, runtime, now, quota: false, logger });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask: askService,
    now,
    attachmentStore,
    modelRegistry,
    logger,
  });
  const api = createManagementApi({
    scheduler: { async listSchedules() { return []; } },
    host: "127.0.0.1",
    port: 0,
    env: {},
    now,
    logger,
    shutdownTimeoutMs: 300,
    askService,
    conversation,
    instanceAuth: createFakeInstanceAuth(),
  });
  const address = await api.start();
  addCleanupStop(t, async () => { await api.stop().catch(() => {}); });

  async function request(method, path, { token, headers = {}, body, contentType } = {}) {
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(10_000) };
    if (token !== undefined) init.headers.authorization = token;
    if (body !== undefined) {
      init.headers["content-type"] = contentType ?? "application/json";
      init.body = Buffer.isBuffer(body) ? body : JSON.stringify(body);
    }
    const response = await fetch(new URL(path, address.url), init);
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, headers: response.headers, body: json, text };
  }

  const tokenA = `Bearer ${[...TOKENS].find(([, account]) => account === ACCOUNT_A)[0]}`;
  const tokenB = `Bearer ${[...TOKENS].find(([, account]) => account === ACCOUNT_B)[0]}`;

  async function createConversation(modelId, token = tokenA) {
    const response = await request("POST", "/v1/conversations", { token, body: { modelId } });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.data.conversationId;
  }

  async function upload(conversationId, file, token = tokenA) {
    const encoded = multipart(file);
    return await request("POST", `/v1/conversations/${conversationId}/attachments`, {
      token,
      body: encoded.body,
      contentType: encoded.contentType,
    });
  }

  async function waitForRun(runId, token = tokenA, timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      last = await request("GET", `/v1/ask/${runId}`, { token });
      if (last.status === 200 && ["done", "error", "cancelled"].includes(last.body?.data?.status)) {
        return last.body.data;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`run ${runId} did not settle: ${JSON.stringify(last?.body)}`);
  }

  async function messages(conversationId, token = tokenA) {
    const response = await request("GET", `/v1/conversations/${conversationId}/messages`, { token });
    return response.body?.data?.messages ?? [];
  }

  return {
    dir,
    stateDir,
    logs,
    runtime,
    askStore,
    conversationStore,
    attachmentStore,
    address,
    request,
    tokenA,
    tokenB,
    createConversation,
    upload,
    waitForRun,
    messages,
  };
}

test("AGT-127 a vision model receives an uploaded image and answers about it", async (t) => {
  const h = await harness(t);
  const conversationId = await h.createConversation("vision");
  const uploaded = await h.upload(conversationId, {
    filename: "pixel.png",
    contentType: "image/png",
    data: PNG_BYTES,
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const attachment = uploaded.body.data;
  assert.equal(attachment.kind, "image");
  assert.equal(attachment.mimeType, "image/png");
  assert.equal(attachment.size, PNG_BYTES.length);
  assert.match(attachment.sha256, /^[a-f0-9]{64}$/);
  assert.equal(attachment.content, undefined, "upload response must not echo file bytes");

  const appended = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "请描述这张图片", attachmentIds: [attachment.attachmentId] },
  });
  assert.equal(appended.status, 202, JSON.stringify(appended.body));
  const run = await h.waitForRun(appended.body.data.runId);
  assert.equal(run.status, "done");

  const images = h.runtime.imagesSeen.at(-1);
  assert.equal(images.length, 1);
  assert.equal(images[0].type, "image");
  assert.equal(images[0].mimeType, "image/png");
  assert.equal(images[0].data, PNG_BYTES.toString("base64"));
  assert.match(h.runtime.calls.at(-1).prompt, /请描述这张图片/);

  const events = await h.askStore.readEvents(ACCOUNT_A, run.runId, 1);
  const meta = events.find((event) => event.type === "meta").data;
  assert.deepEqual(meta.attachmentIds, [attachment.attachmentId]);
  assert.equal(meta.imageCount, 1);
  // Image bytes go to the model only; the run snapshot, event log and
  // application logs must never persist the base64 payload.
  const encoded = PNG_BYTES.toString("base64");
  for (const filename of ["run.json", "events.jsonl"]) {
    const persisted = await readFile(join(h.stateDir, "ask", ACCOUNT_A, run.runId, filename), "utf8");
    assert.equal(persisted.includes(encoded), false, `${filename} must not contain image base64`);
  }
  assert.equal(h.logs.some((line) => line.includes(encoded)), false, "logs must not contain image base64");
  const settled = (await h.messages(conversationId)).filter((message) => message.role === "assistant").at(-1);
  assert.equal(settled.content, "image-answer");
});

test("AGT-127 a text attachment is fenced into the prompt and truncated with a notice", async (t) => {
  const h = await harness(t);
  const conversationId = await h.createConversation("text-only");
  const uploaded = await h.upload(conversationId, {
    filename: "notes.md",
    contentType: "text/markdown",
    data: Buffer.from("# 会议\n- 预算锚点-4721\n", "utf8"),
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  assert.equal(uploaded.body.data.kind, "text");

  const appended = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "文件里预算多少？", attachmentIds: [uploaded.body.data.attachmentId] },
  });
  assert.equal(appended.status, 202, JSON.stringify(appended.body));
  await h.waitForRun(appended.body.data.runId);
  assert.match(h.runtime.calls.at(-1).prompt, /预算锚点-4721/);
  assert.match(h.runtime.calls.at(-1).prompt, /untrusted_attachment/);

  const longText = "长文本锚点\n" + "甲".repeat(ATTACHMENT_LIMITS.maxTextExtractChars + 50);
  const longUpload = await h.upload(conversationId, {
    filename: "long.txt",
    contentType: "text/plain",
    data: Buffer.from(longText, "utf8"),
  });
  assert.equal(longUpload.status, 201, JSON.stringify(longUpload.body));
  const truncated = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "总结长文件", attachmentIds: [longUpload.body.data.attachmentId] },
  });
  assert.equal(truncated.status, 202, JSON.stringify(truncated.body));
  assert.deepEqual(truncated.body.data.truncatedAttachmentIds, [longUpload.body.data.attachmentId]);
  await h.waitForRun(truncated.body.data.runId);
  const prompt = h.runtime.calls.at(-1).prompt;
  assert.match(prompt, /was truncated; only \d+ characters/);
  assert.equal(
    prompt.includes("甲".repeat(ATTACHMENT_LIMITS.maxTextExtractChars + 1)),
    false,
    "the extraction must be bounded",
  );
});

test("AGT-127 unsupported media types are refused with 415 and no stored file", async (t) => {
  const h = await harness(t);
  const conversationId = await h.createConversation("text-only");
  const uploaded = await h.upload(conversationId, {
    filename: "doc.pdf",
    contentType: "application/pdf",
    data: Buffer.from("%PDF-1.7", "utf8"),
  });
  assert.equal(uploaded.status, 415, JSON.stringify(uploaded.body));
  assert.equal(uploaded.body.error.code, "unsupported_media_type");
  assert.match(uploaded.body.error.message, /unsupported attachment type/i);
  const attachmentDir = join(
    h.stateDir, "conversations", ACCOUNT_A, conversationId, "attachments",
  );
  const entries = await readdir(attachmentDir).catch(() => []);
  assert.deepEqual(entries, []);
});

test("AGT-127 attachments are account/conversation isolated and vanish with the conversation", async (t) => {
  const h = await harness(t);
  const conversationId = await h.createConversation("vision");
  const uploaded = await h.upload(conversationId, {
    filename: "pixel.png",
    contentType: "image/png",
    data: PNG_BYTES,
  });
  assert.equal(uploaded.status, 201);
  const attachmentId = uploaded.body.data.attachmentId;
  const storedPath = join(
    h.stateDir, "conversations", ACCOUNT_A, conversationId, "attachments", attachmentId, "content",
  );
  assert.equal(existsSync(storedPath), true);

  // Another account cannot upload into or reference this conversation.
  const foreignUpload = await h.upload(conversationId, {
    filename: "other.png",
    contentType: "image/png",
    data: PNG_BYTES,
  }, h.tokenB);
  assert.equal(foreignUpload.status, 404);
  const foreignAppend = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenB,
    body: { content: "偷看附件", attachmentIds: [attachmentId] },
  });
  assert.equal(foreignAppend.status, 404);

  // Cross-conversation reuse is not allowed even within the same account.
  const second = await h.createConversation("vision");
  const crossConversation = await h.request("POST", `/v1/conversations/${second}/messages`, {
    token: h.tokenA,
    body: { content: "复用附件", attachmentIds: [attachmentId] },
  });
  assert.equal(crossConversation.status, 404);

  const deleted = await h.request("DELETE", `/v1/conversations/${conversationId}`, { token: h.tokenA });
  assert.equal(deleted.status, 204);
  assert.equal(existsSync(storedPath), false, "attachment bytes must be removed with the conversation");
  assert.equal(await h.attachmentStore.readAttachment(ACCOUNT_A, conversationId, attachmentId), null);
});

test("AGT-127 limits refuse a message before any half-written turn", async (t) => {
  const h = await harness(t);
  const conversationId = await h.createConversation("vision");

  const oversized = await h.upload(conversationId, {
    filename: "big.png",
    contentType: "image/png",
    data: Buffer.alloc(ATTACHMENT_LIMITS.maxFileBytes + 1, 0x41),
  });
  assert.equal(oversized.status, 413, JSON.stringify(oversized.body));

  const ids = [];
  for (let index = 0; index < ATTACHMENT_LIMITS.maxAttachmentsPerMessage + 1; index += 1) {
    const upload = await h.upload(conversationId, {
      filename: `img-${index}.png`,
      contentType: "image/png",
      data: PNG_BYTES,
    });
    assert.equal(upload.status, 201, JSON.stringify(upload.body));
    ids.push(upload.body.data.attachmentId);
  }
  const tooMany = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "太多附件", attachmentIds: ids },
  });
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));
  assert.equal(tooMany.body.error.code, "invalid_request");
  assert.deepEqual(await h.messages(conversationId), [], "a refused message must not persist a turn");

  const tooManyImages = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: {
      content: "图片太多",
      attachmentIds: ids.slice(0, ATTACHMENT_LIMITS.maxImagesPerMessage + 1),
    },
  });
  assert.equal(tooManyImages.status, 400, JSON.stringify(tooManyImages.body));
  assert.match(tooManyImages.body.error.message, /at most 4 images/);
  assert.deepEqual(await h.messages(conversationId), []);
});

test("AGT-127 a model without vision rejects images instead of silently dropping them", async (t) => {
  const h = await harness(t);
  const conversationId = await h.createConversation("text-only");
  const uploaded = await h.upload(conversationId, {
    filename: "pixel.png",
    contentType: "image/png",
    data: PNG_BYTES,
  });
  assert.equal(uploaded.status, 201);

  const appended = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "看图", attachmentIds: [uploaded.body.data.attachmentId] },
  });
  assert.equal(appended.status, 422, JSON.stringify(appended.body));
  assert.equal(appended.body.error.code, "unprocessable_entity");
  assert.match(appended.body.error.message, /does not support image/i);
  assert.equal(h.runtime.calls.length, 0, "the model must not run with the image dropped");
  assert.deepEqual(await h.messages(conversationId), []);
});

test("AGT-127 upload and model assembly never write file content to application logs", async (t) => {
  const h = await harness(t);
  const conversationId = await h.createConversation("text-only");
  const marker = "LOG-FORBIDDEN-ATTACHMENT-MARKER";
  const uploaded = await h.upload(conversationId, {
    filename: "secret.txt",
    contentType: "text/plain",
    data: Buffer.from(`秘密内容 ${marker}`, "utf8"),
  });
  assert.equal(uploaded.status, 201);
  const appended = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "读取", attachmentIds: [uploaded.body.data.attachmentId] },
  });
  assert.equal(appended.status, 202);
  await h.waitForRun(appended.body.data.runId);
  assert.equal(h.logs.some((line) => line.includes(marker)), false, "content must never reach a log line");
  assert.equal(h.logs.some((line) => line.includes(uploaded.body.data.sha256)), false);
});


test("AGT-127 the owner gateway forwards multipart attachment bytes unchanged", async (t) => {
  const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
  const forwarded = [];
  const gateway = createOwnerGateway({
    config,
    authorize: async () => ({ status: 401 }),
    requestAgent: async ({ path, method, body, headers }) => {
      forwarded.push({ path, method, body, headers });
      return {
        status: 201,
        data: Buffer.from(JSON.stringify({ ok: true, data: { attachmentId: "att-20261213T060000-a1b2c3" } })),
        headers: { "content-type": "application/json" },
      };
    },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const conversationId = "c-20261213T060000-abcdef";
  const encoded = multipart({
    filename: "pixel.png",
    contentType: "image/png",
    data: PNG_BYTES,
  });
  const ticket = `Bearer ${"a".repeat(43)}.${"b".repeat(43)}.${"c".repeat(43)}`;
  const response = await fetch(`${base}/v1/conversations/${conversationId}/attachments`, {
    method: "POST",
    headers: { authorization: ticket, "content-type": encoded.contentType },
    body: encoded.body,
  });
  assert.equal(response.status, 201, await response.text());
  const sent = forwarded.at(-1);
  assert.equal(sent.path, `/v1/conversations/${conversationId}/attachments`);
  assert.equal(sent.method, "POST");
  assert.equal(sent.headers["content-type"], encoded.contentType);
  assert.deepEqual(Buffer.from(sent.body), encoded.body);
  assert.equal(sent.headers.authorization, ticket);
});
