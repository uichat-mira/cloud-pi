/**
 * AGT-153: scanned-PDF visual OCR (bounded page images) and legacy `.doc` /
 * `.ppt` read support. Tests run offline with real PDF/OLE parsers and real
 * rasterization; only the model runtime is a deterministic double.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import CFB from "cfb";
import { loadImage } from "@napi-rs/canvas";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { createAskService } from "../src/api/ask-service.mjs";
import { createAskRuntimeAdapter } from "../src/ask/runtime.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createManagementApi } from "../src/api/server.mjs";
import {
  ATTACHMENT_LIMITS,
  assertImageBlocks,
  createAttachmentStore,
  isOcrImageBlock,
  markOcrImageBlock,
} from "../src/conversation/attachments.mjs";
import {
  OFFICE_ERROR,
  OFFICE_FORMAT,
  analyzePdf,
  extractDoc,
  extractOfficeDocument,
  extractPpt,
  parsePptStream,
  renderPdfOcrPages,
  validateOfficeDocument,
} from "../src/office/index.mjs";
import {
  attachmentAccept,
  classifyAttachment,
  validateAttachment,
} from "../web/src/lib/attachments.ts";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";
import {
  createVisionModelRegistry,
  createVisionStores,
  PNG_BASE64,
  VISION_NOW_MS,
  waitForAskRun,
} from "./helpers/vision-fixture.mjs";

const ACCOUNT = "acct_office_153";
const DOC_MIME = "application/msword";
const PPT_MIME = "application/vnd.ms-powerpoint";
const PDF_MIME = "application/pdf";

// ---------------------------------------------------------------------------
// Fixture builders (OLE .doc / .ppt and PDF)
// ---------------------------------------------------------------------------

function makeDocBuffer(text, { encrypted = false } = {}) {
  const units = Buffer.from(text, "utf16le");
  const textOffset = 0x600;
  const word = Buffer.alloc(Math.max(4096, textOffset + units.length + 512));
  word.writeUInt16LE(0xa5ec, 0);
  word.writeUInt16LE(encrypted ? 0x0100 : 0, 0x0a);
  word.writeUInt32LE(textOffset, 0x18);
  const ccp = units.length / 2;
  word.writeUInt32LE(ccp, 0x4c);
  word.writeUInt32LE(0, 0x1a2);
  units.copy(word, textOffset);
  const table = Buffer.alloc(64);
  table.writeUInt8(2, 0);
  table.writeUInt32LE(16, 1);
  table.writeUInt32LE(0, 5);
  table.writeUInt32LE(ccp, 9);
  table.writeUInt16LE(0, 13);
  table.writeUInt32LE(textOffset, 15);
  table.writeUInt16LE(0, 19);
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "/WordDocument", word);
  CFB.utils.cfb_add(cfb, "/0Table", table);
  return Buffer.from(CFB.write(cfb, { type: "buffer" }));
}

function pptRecord(type, instance, ver, payload) {
  const header = Buffer.alloc(8);
  header.writeUInt16LE((ver & 0x0f) | ((instance & 0x0fff) << 4), 0);
  header.writeUInt16LE(type, 2);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function pptTextChars(text) {
  return pptRecord(4000, 0, 0, Buffer.from(text, "utf16le"));
}

function pptTextBytes(text) {
  return pptRecord(4001, 0, 0, Buffer.from(text, "latin1"));
}

function makePptBuffer({ slideList = true } = {}) {
  const textHeader = pptRecord(3999, 0, 0, Buffer.from([0, 0, 0, 0]));
  const persist = pptRecord(1011, 0, 0, Buffer.alloc(20));
  const stream = slideList
    ? pptRecord(
        1000,
        0,
        0xf,
        pptRecord(
          4080,
          1,
          0xf,
          Buffer.concat([
            persist,
            textHeader,
            pptTextChars("第一页标题-153"),
            pptTextChars("第一页正文-锚点"),
            persist,
            textHeader,
            pptTextBytes("Slide 2 body text"),
          ]),
        ),
      )
    : pptRecord(
        1000,
        0,
        0xf,
        Buffer.concat([
          pptRecord(1006, 0, 0xf, Buffer.concat([textHeader, pptTextChars("Slide container one")])),
          pptRecord(1006, 0, 0xf, Buffer.concat([textHeader, pptTextChars("Slide container two")])),
        ]),
      );
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "/PowerPoint Document", stream);
  return Buffer.from(CFB.write(cfb, { type: "buffer" }));
}

function makePptWithoutDocumentStream() {
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "/Current User", Buffer.alloc(32));
  return Buffer.from(CFB.write(cfb, { type: "buffer" }));
}

function makePptEncryptedBuffer() {
  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "/PowerPoint Document", pptRecord(1000, 0, 0xf, Buffer.alloc(0)));
  CFB.utils.cfb_add(cfb, "/EncryptedSummary", Buffer.alloc(16));
  return Buffer.from(CFB.write(cfb, { type: "buffer" }));
}

async function makePdf(specs) {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (const spec of specs) {
    const page = document.addPage([400, 600]);
    if (spec.text) {
      page.drawText(spec.text, { x: 40, y: 520, size: 16, font });
    }
  }
  return Buffer.from(await document.save());
}

function multipart({ filename, contentType, data }) {
  const boundary = "----cloudpi-agt153-boundary";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([head, data, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// ---------------------------------------------------------------------------
// Conversation harnesses
// ---------------------------------------------------------------------------

function createFakeRuntime() {
  const calls = [];
  return {
    calls,
    model: { providerId: "fake", modelId: "fake-runtime" },
    async run(prompt, { images, onEvent } = {}) {
      calls.push({ prompt, images: images ?? [] });
      const text = "office-153-answer";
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

async function buildConversationHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt153-"));
  useTempDir(t, dir);
  const now = () => new Date(VISION_NOW_MS);
  const { askStore, conversationStore, memoryStore, attachmentStore } = createVisionStores({
    stateDir: join(dir, "state"),
    now,
  });
  const modelRegistry = createVisionModelRegistry();
  const runtime = createFakeRuntime();
  const ask = createAskService({ store: askStore, runtime, now, quota: false });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask,
    now,
    attachmentStore,
    modelRegistry,
  });
  return { dir, askStore, conversationStore, memoryStore, attachmentStore, ask, conversation, runtime };
}

function createFakeInstanceAuth(tokens) {
  return {
    async authenticate(authorization) {
      const token = String(authorization ?? "").replace(/^Bearer\s+/i, "");
      const accountId = tokens.get(token);
      return accountId ? { ok: true, accountId } : { ok: false, status: 401 };
    },
  };
}

async function buildHttpHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt153-http-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const now = () => new Date(VISION_NOW_MS);
  const tokens = new Map([["a.a.acct153", ACCOUNT]]);
  const { askStore, conversationStore, memoryStore, attachmentStore } = createVisionStores({
    stateDir,
    now,
  });
  const modelRegistry = createVisionModelRegistry();
  const runtime = createFakeRuntime();
  const askService = createAskService({ store: askStore, runtime, now, quota: false });
  const conversation = createConversationService({
    conversationStore,
    memoryStore,
    ask: askService,
    now,
    attachmentStore,
    modelRegistry,
  });
  const api = createManagementApi({
    scheduler: { async listSchedules() { return []; } },
    host: "127.0.0.1",
    port: 0,
    env: {},
    now,
    shutdownTimeoutMs: 300,
    askService,
    conversation,
    instanceAuth: createFakeInstanceAuth(tokens),
  });
  const address = await api.start();
  addCleanupStop(t, async () => {
    await api.stop().catch(() => {});
  });
  const token = `Bearer ${[...tokens][0][0]}`;
  async function request(method, path, { body, contentType } = {}) {
    const init = { method, headers: { authorization: token }, signal: AbortSignal.timeout(15_000) };
    if (body !== undefined) {
      init.headers["content-type"] = contentType ?? "application/json";
      init.body = Buffer.isBuffer(body) ? body : JSON.stringify(body);
    }
    const response = await fetch(new URL(path, address.url), init);
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, body: json, text };
  }
  async function upload(conversationId, file) {
    const encoded = multipart(file);
    return await request("POST", `/v1/conversations/${conversationId}/attachments`, {
      body: encoded.body,
      contentType: encoded.contentType,
    });
  }
  const created = await request("POST", "/v1/conversations", {
    body: { modelId: "vision" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const conversationId = created.body.data.conversationId;
  return { dir, stateDir, attachmentStore, runtime, request, upload, conversationId };
}

// ---------------------------------------------------------------------------
// Legacy .doc / .ppt extraction
// ---------------------------------------------------------------------------

test("AGT-153 extracts .doc body and table-cell text anchors", async () => {
  const buffer = makeDocBuffer("正文锚点-4721\r表格甲\x07表格乙\x07\r结尾段落");
  const text = await extractOfficeDocument(OFFICE_FORMAT.DOC, buffer);
  assert.match(text, /正文锚点-4721/);
  assert.match(text, /表格甲\t表格乙/);
  assert.match(text, /结尾段落/);
  assert.equal(text.indexOf("正文锚点-4721") < text.indexOf("结尾段落"), true);
});

test("AGT-153 extracts .ppt slides in record order and supports Slide containers", async () => {
  const text = await extractPpt(makePptBuffer({ slideList: true }));
  assert.match(text, /## Slide 1 \/ 第 1 页/);
  assert.match(text, /第一页标题-153/);
  assert.match(text, /第一页正文-锚点/);
  assert.match(text, /## Slide 2 \/ 第 2 页/);
  assert.match(text, /Slide 2 body text/);
  assert.equal(text.indexOf("第一页标题-153") < text.indexOf("Slide 2 body text"), true);
  assert.match(text, /best-effort|尽力提取/i);

  const containerText = await extractPpt(makePptBuffer({ slideList: false }));
  assert.match(containerText, /## Slide 1 \/ 第 1 页/);
  assert.match(containerText, /Slide container one/);
  assert.match(containerText, /## Slide 2 \/ 第 2 页/);
  assert.match(containerText, /Slide container two/);

  assert.throws(() => parsePptStream(Buffer.from("short")), (error) => error?.code === OFFICE_ERROR.CORRUPT);
});

test("AGT-153 validates legacy OLE structure and rejects disguised, corrupt and encrypted files", async () => {
  const doc = makeDocBuffer("valid doc");
  const ppt = makePptBuffer();
  await validateOfficeDocument(OFFICE_FORMAT.DOC, doc);
  await validateOfficeDocument(OFFICE_FORMAT.PPT, ppt);

  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.DOC, Buffer.from("not ole")),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.PPT, Buffer.from("not ole")),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.DOC, ppt),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.PPT, doc),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.PPT, makePptWithoutDocumentStream()),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
  const corruptOle = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0]);
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.DOC, corruptOle),
    (error) => error?.code === OFFICE_ERROR.CORRUPT,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.DOC, makeDocBuffer("locked", { encrypted: true })),
    (error) => error?.code === OFFICE_ERROR.ENCRYPTED,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.PPT, makePptEncryptedBuffer()),
    (error) => error?.code === OFFICE_ERROR.ENCRYPTED,
  );
  await assert.rejects(
    extractDoc(Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.from("EncryptedPackage", "utf16le")])),
    (error) => error?.code === OFFICE_ERROR.ENCRYPTED,
  );
  await assert.rejects(
    extractPpt(Buffer.from("not a ppt")),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
});

test("AGT-153 web client accepts .doc/.ppt and enforces the same allowlist", () => {
  assert.deepEqual(classifyAttachment({ name: "plan.doc", type: "application/msword", size: 10 }), {
    kind: "office",
    mimeType: DOC_MIME,
  });
  assert.deepEqual(classifyAttachment({ name: "slides.ppt", type: "", size: 10 }), {
    kind: "office",
    mimeType: PPT_MIME,
  });
  assert.match(attachmentAccept(true), /\.doc,/);
  assert.match(attachmentAccept(false), /\.ppt/);
  assert.match(attachmentAccept(false), /application\/msword/);
  assert.match(attachmentAccept(false), /application\/vnd\.ms-powerpoint/);
  assert.equal(validateAttachment({ name: "plan.doc", type: DOC_MIME, size: 10 }, { supportsVision: false }).ok, true);
  assert.equal(validateAttachment({ name: "slides.ppt", type: PPT_MIME, size: 10 }, { supportsVision: false }).ok, true);
  assert.equal(classifyAttachment({ name: "macro.docm", type: "", size: 10 }), null);
  assert.equal(classifyAttachment({ name: "macro.pptm", type: "", size: 10 }), null);
});

// ---------------------------------------------------------------------------
// OCR page analysis and rasterization
// ---------------------------------------------------------------------------

test("AGT-153 PDF page analysis flags only pages without a text layer", async () => {
  const pdf = await makePdf([
    {},
    { text: "Text layer anchor on page two" },
    {},
  ]);
  const analysis = await analyzePdf(pdf);
  assert.equal(analysis.pageCount, 3);
  assert.deepEqual(
    analysis.pages.map((page) => [page.pageNumber, page.hasText]),
    [[1, false], [2, true], [3, false]],
  );
  assert.match(analysis.text, /Text layer anchor on page two/);
});

test("AGT-153 rendered OCR page images decode and respect dimension/byte caps", async () => {
  const pdf = await makePdf([{}]);
  const rendered = await renderPdfOcrPages(pdf, [1]);
  assert.equal(rendered.failures.length, 0);
  assert.equal(rendered.images.length, 1);
  const [item] = rendered.images;
  assert.equal(item.pageNumber, 1);
  assert.equal(item.width <= 1600 && item.height <= 1600, true);
  assert.equal(item.width * item.height <= 2_500_000, true);
  assert.equal(item.bytes <= 2 * 1024 * 1024, true);
  assert.equal(item.image.type, "image");
  assert.equal(["image/png", "image/jpeg"].includes(item.image.mimeType), true);
  const decoded = await loadImage(Buffer.from(item.image.data, "base64"));
  assert.equal(decoded.width, item.width);
  assert.equal(decoded.height, item.height);

  const capped = await renderPdfOcrPages(pdf, [1, 2, 3], { maxPages: 2 });
  assert.equal(capped.images.length, 1, "page 2 is out of range and should fail per-page");
  assert.equal(capped.failures[0].pageNumber, 2);

  const tinyBytes = await renderPdfOcrPages(pdf, [1], { maxImageBytes: 10 });
  assert.equal(tinyBytes.images.length, 0);
  assert.match(tinyBytes.failures[0].reason, /byte limit|rendering failed/i);

  const encrypted = Buffer.from("%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >> endobj\nstartxref\n0\n%%EOF\n");
  await assert.rejects(
    analyzePdf(encrypted),
    (error) => error?.code === OFFICE_ERROR.CORRUPT || error?.code === OFFICE_ERROR.ENCRYPTED,
  );
});

// ---------------------------------------------------------------------------
// Conversation integration
// ---------------------------------------------------------------------------

async function appendAndWait(h, conversationId, body) {
  const appended = await h.conversation.appendMessage(conversationId, body, { accountId: ACCOUNT });
  const run = await waitForAskRun(h.ask, appended.runId, { accountId: ACCOUNT });
  assert.equal(run.status, "done", JSON.stringify(run));
  return { appended, run, call: h.runtime.calls.at(-1) };
}

test("AGT-153 mixed PDF sends only no-text pages to a vision model; pure text PDF sends none", async (t) => {
  const h = await buildConversationHarness(t);
  const conversation = await h.conversation.createConversation({ modelId: "vision" }, { accountId: ACCOUNT });
  const mixed = await makePdf([{}, { text: "Text layer anchor page two" }, {}]);
  const stored = await h.attachmentStore.createAttachment({
    accountId: ACCOUNT,
    conversationId: conversation.conversationId,
    kind: "office",
    mimeType: PDF_MIME,
    data: mixed,
    filename: "scan-mixed.pdf",
  });
  const { call, appended } = await appendAndWait(h, conversation.conversationId, {
    content: "读取混合 PDF",
    attachmentIds: [stored.attachmentId],
  });
  assert.equal(call.images.length, 2, "only pages 1 and 3 should be rendered");
  assert.equal(call.images.every((image) => image.type === "image"), true);
  assert.equal(call.images.every((image) => isOcrImageBlock(image)), true);
  for (const image of call.images) {
    assert.equal(["image/png", "image/jpeg"].includes(image.mimeType), true);
    const decoded = await loadImage(Buffer.from(image.data, "base64"));
    assert.equal(decoded.width * decoded.height <= 2_500_000, true);
    assert.equal(Buffer.byteLength(image.data, "base64") <= ATTACHMENT_LIMITS.maxOcrImageBytes, true);
  }
  assert.match(call.prompt, /Text layer anchor page two/);
  assert.match(call.prompt, /<untrusted_attachment id="att-/);
  assert.match(call.prompt, /PDF visual OCR status/);
  assert.match(call.prompt, /第 1, 3 页/);
  assert.equal(appended.attachmentIds.includes(stored.attachmentId), true);

  const pureText = await makePdf([{ text: "Plain text page one anchor" }, { text: "Plain text page two anchor" }]);
  const textStored = await h.attachmentStore.createAttachment({
    accountId: ACCOUNT,
    conversationId: conversation.conversationId,
    kind: "office",
    mimeType: PDF_MIME,
    data: pureText,
    filename: "text-only.pdf",
  });
  const textResult = await appendAndWait(h, conversation.conversationId, {
    content: "读取文本 PDF",
    attachmentIds: [textStored.attachmentId],
  });
  assert.equal(textResult.call.images.length, 0, "a text PDF must not produce OCR images");
  assert.match(textResult.call.prompt, /Plain text page one anchor/);
  assert.doesNotMatch(textResult.call.prompt, /PDF visual OCR status/);
});

test("AGT-153 text-only model receives no OCR images and gets a clear switch-model notice", async (t) => {
  const h = await buildConversationHarness(t);
  const conversation = await h.conversation.createConversation({ modelId: "text-only" }, { accountId: ACCOUNT });
  const scanned = await makePdf([{}]);
  const stored = await h.attachmentStore.createAttachment({
    accountId: ACCOUNT,
    conversationId: conversation.conversationId,
    kind: "office",
    mimeType: PDF_MIME,
    data: scanned,
    filename: "scanned.pdf",
  });
  const { call } = await appendAndWait(h, conversation.conversationId, {
    content: "识别扫描件",
    attachmentIds: [stored.attachmentId],
  });
  assert.equal(call.images.length, 0);
  assert.match(call.prompt, /当前模型不支持图片\/视觉/);
  assert.match(call.prompt, /无法进行扫描件识别/);
  assert.match(call.prompt, /请切换支持视觉的模型/);
});

test("AGT-153 OCR page cap truncates with an explicit notice naming rendered and remaining pages", async (t) => {
  const h = await buildConversationHarness(t);
  const conversation = await h.conversation.createConversation({ modelId: "vision" }, { accountId: ACCOUNT });
  const scanned = await makePdf(Array.from({ length: 8 }, () => ({})));
  const stored = await h.attachmentStore.createAttachment({
    accountId: ACCOUNT,
    conversationId: conversation.conversationId,
    kind: "office",
    mimeType: PDF_MIME,
    data: scanned,
    filename: "scan-8-pages.pdf",
  });
  const { call } = await appendAndWait(h, conversation.conversationId, {
    content: "识别 8 页扫描件",
    attachmentIds: [stored.attachmentId],
  });
  assert.equal(call.images.length, ATTACHMENT_LIMITS.maxOcrPagesPerPdf);
  assert.equal(ATTACHMENT_LIMITS.maxOcrPagesPerPdf, 6);
  assert.match(call.prompt, /仅前 6 页已作为图片识别，其余 2 页未 OCR/);
});

test("AGT-153 encrypted/corrupt stored PDF fails readably without crashing and render failures preserve text", async (t) => {
  const h = await buildConversationHarness(t);
  const conversation = await h.conversation.createConversation({ modelId: "vision" }, { accountId: ACCOUNT });
  const encrypted = await h.attachmentStore.createAttachment({
    accountId: ACCOUNT,
    conversationId: conversation.conversationId,
    kind: "office",
    mimeType: PDF_MIME,
    data: Buffer.from("%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >> endobj\nstartxref\n0\n%%EOF\n"),
    filename: "encrypted.pdf",
  });
  const encryptedResult = await appendAndWait(h, conversation.conversationId, {
    content: "读取加密 PDF",
    attachmentIds: [encrypted.attachmentId],
  });
  assert.equal(encryptedResult.call.images.length, 0);
  assert.match(encryptedResult.call.prompt, /无法解析办公文档/);
  assert.match(encryptedResult.call.prompt, /encrypted|password/i);
  assert.match(encryptedResult.call.prompt, /<untrusted_attachment/);

  const tinyFailure = await renderPdfOcrPages(await makePdf([{}]), [1], { maxImageBytes: 10 });
  assert.equal(tinyFailure.images.length, 0);
  assert.match(tinyFailure.failures[0].reason, /byte limit|rendering failed/i);
});

test("AGT-153 OCR image blocks are bounded separately from the existing user-image guard", () => {
  const userImages = Array.from({ length: ATTACHMENT_LIMITS.maxImagesPerMessage + 1 }, () => ({
    type: "image",
    data: PNG_BASE64,
    mimeType: "image/png",
  }));
  assert.throws(() => assertImageBlocks(userImages), (error) => error.code === "too_many_images");

  const ocrImages = Array.from({ length: ATTACHMENT_LIMITS.maxOcrPagesPerMessage }, () =>
    markOcrImageBlock({ type: "image", data: PNG_BASE64, mimeType: "image/png" }),
  );
  assert.doesNotThrow(() => assertImageBlocks(ocrImages));
  assert.deepEqual(Object.keys(ocrImages[0]).sort(), ["data", "mimeType", "type"]);
  assert.throws(
    () => assertImageBlocks([...ocrImages, markOcrImageBlock({ type: "image", data: PNG_BASE64, mimeType: "image/png" })]),
    (error) => error.code === "too_many_ocr_images",
  );
  const combined = [
    ...Array.from({ length: ATTACHMENT_LIMITS.maxImagesPerMessage }, () => ({
      type: "image",
      data: PNG_BASE64,
      mimeType: "image/png",
    })),
    ...ocrImages,
  ];
  assert.doesNotThrow(() => assertImageBlocks(combined));
});

test("AGT-153 Ask adapter validates OCR-marked image blocks at the model boundary", async () => {
  const calls = [];
  const port = {
    model: { providerId: "test", modelId: "vision-model" },
    async runAgent(spec) {
      calls.push(spec);
      return {
        status: "completed",
        text: "ok",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        toolCalls: [],
      };
    },
  };
  const adapter = createAskRuntimeAdapter({ runtimePort: port });
  const ocr = Array.from({ length: ATTACHMENT_LIMITS.maxOcrPagesPerMessage }, () =>
    markOcrImageBlock({ type: "image", data: PNG_BASE64, mimeType: "image/png" }),
  );
  await adapter.run("ocr", { images: ocr });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].images.length, ATTACHMENT_LIMITS.maxOcrPagesPerMessage);
  await assert.rejects(
    () => adapter.run("bad", { images: [{ type: "image", data: "not-base64", mimeType: "image/gif" }] }),
    (error) => error.code === "invalid_image",
  );
  assert.equal(calls.length, 1);
});

// ---------------------------------------------------------------------------
// HTTP upload + prompt fencing for legacy formats
// ---------------------------------------------------------------------------

test("AGT-153 HTTP upload accepts .doc/.ppt, rejects invalid variants and preserves bytes", async (t) => {
  const h = await buildHttpHarness(t);
  const doc = makeDocBuffer("HTTP正文锚点-153\r表格甲\x07表格乙");
  const ppt = makePptBuffer();
  for (const fixture of [
    { filename: "legacy.doc", contentType: DOC_MIME, data: doc },
    { filename: "legacy.ppt", contentType: PPT_MIME, data: ppt },
  ]) {
    const uploaded = await h.upload(h.conversationId, fixture);
    assert.equal(uploaded.status, 201, `${fixture.filename}: ${JSON.stringify(uploaded.body)}`);
    assert.equal(uploaded.body.data.kind, "office");
    assert.equal(uploaded.body.data.mimeType, fixture.contentType);
    const stored = await h.attachmentStore.readAttachment(ACCOUNT, h.conversationId, uploaded.body.data.attachmentId);
    assert.deepEqual(stored.data, fixture.data);
  }

  const attachmentDir = join(h.stateDir, "conversations", ACCOUNT, h.conversationId, "attachments");
  const before = (await readdir(attachmentDir)).length;
  const rejected = [
    {
      filename: "disguised.doc",
      contentType: DOC_MIME,
      data: ppt,
      expected: 422,
      pattern: /WordDocument|OLE|valid/i,
    },
    {
      filename: "disguised.ppt",
      contentType: PPT_MIME,
      data: doc,
      expected: 422,
      pattern: /PowerPoint Document|OLE|valid/i,
    },
    {
      filename: "broken.doc",
      contentType: DOC_MIME,
      data: Buffer.from("not an ole doc"),
      expected: 422,
      pattern: /OLE|legacy .doc|valid/i,
    },
    {
      filename: "broken.ppt",
      contentType: PPT_MIME,
      data: Buffer.from("not an ole ppt"),
      expected: 422,
      pattern: /OLE|legacy .ppt|valid/i,
    },
    {
      filename: "locked.doc",
      contentType: DOC_MIME,
      data: makeDocBuffer("locked", { encrypted: true }),
      expected: 422,
      pattern: /encrypted|password/i,
    },
    {
      filename: "locked.ppt",
      contentType: PPT_MIME,
      data: makePptEncryptedBuffer(),
      expected: 422,
      pattern: /encrypted|password/i,
    },
    {
      filename: "mismatch.doc",
      contentType: PDF_MIME,
      data: await makePdf([{ text: "Text layer anchor" }]),
      expected: 415,
      pattern: /match|extension|MIME/i,
    },
  ];
  for (const fixture of rejected) {
    const response = await h.upload(h.conversationId, fixture);
    assert.equal(response.status, fixture.expected, `${fixture.filename}: ${JSON.stringify(response.body)}`);
    assert.match(response.body.error.message, fixture.pattern);
    assert.equal(JSON.stringify(response.body).includes(h.stateDir), false);
  }
  assert.equal((await readdir(attachmentDir)).length, before, "rejected uploads must not persist files");
});

test("AGT-153 .doc/.ppt conversation prompts fence content and apply the shared truncation budget", async (t) => {
  const h = await buildHttpHarness(t);
  const doc = makeDocBuffer("HTTP正文锚点-153\r表格甲\x07表格乙");
  const ppt = makePptBuffer();
  const docUpload = await h.upload(h.conversationId, { filename: "legacy.doc", contentType: DOC_MIME, data: doc });
  assert.equal(docUpload.status, 201, JSON.stringify(docUpload.body));
  const pptUpload = await h.upload(h.conversationId, { filename: "legacy.ppt", contentType: PPT_MIME, data: ppt });
  assert.equal(pptUpload.status, 201, JSON.stringify(pptUpload.body));

  const first = await h.request("POST", `/v1/conversations/${h.conversationId}/messages`, {
    body: { content: "读取旧格式", attachmentIds: [docUpload.body.data.attachmentId, pptUpload.body.data.attachmentId] },
  });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const firstRunId = first.body.data.runId;
  const deadline = Date.now() + 5_000;
  let settled;
  do {
    const response = await h.request("GET", `/v1/ask/${firstRunId}`);
    settled = response.body?.data;
    if (["done", "error", "cancelled"].includes(settled?.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  assert.equal(settled?.status, "done");
  const prompt = h.runtime.calls.at(-1).prompt;
  assert.match(prompt, /<untrusted_attachment id="att-/);
  assert.match(prompt, /HTTP正文锚点-153/);
  assert.match(prompt, /表格甲\t表格乙/);
  assert.match(prompt, /第一页标题-153/);
  assert.match(prompt, /Slide 2 body text/);

  const second = await h.request("POST", "/v1/conversations", { body: { modelId: "text-only" } });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const secondId = second.body.data.conversationId;
  const longDoc = makeDocBuffer(`长文档锚点\n${"甲".repeat(ATTACHMENT_LIMITS.maxTextExtractChars + 200)}`);
  const longUpload = await h.upload(secondId, { filename: "long.doc", contentType: DOC_MIME, data: longDoc });
  assert.equal(longUpload.status, 201, JSON.stringify(longUpload.body));
  const longAppend = await h.request("POST", `/v1/conversations/${secondId}/messages`, {
    body: { content: "总结长文档", attachmentIds: [longUpload.body.data.attachmentId] },
  });
  assert.equal(longAppend.status, 202, JSON.stringify(longAppend.body));
  assert.deepEqual(longAppend.body.data.truncatedAttachmentIds, [longUpload.body.data.attachmentId]);
  const longRunId = longAppend.body.data.runId;
  const longDeadline = Date.now() + 5_000;
  let longSettled;
  do {
    const response = await h.request("GET", `/v1/ask/${longRunId}`);
    longSettled = response.body?.data;
    if (["done", "error", "cancelled"].includes(longSettled?.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < longDeadline);
  assert.equal(longSettled?.status, "done");
  const longPrompt = h.runtime.calls.at(-1).prompt;
  assert.match(longPrompt, /长文档锚点/);
  assert.match(longPrompt, /was truncated; only \d+ characters/);
  assert.equal(longPrompt.includes("甲".repeat(ATTACHMENT_LIMITS.maxTextExtractChars + 1)), false);
});
