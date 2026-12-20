/**
 * AGT-151: office document upload/read/write + downloadable conversation files.
 *
 * All parsing, generation and PDF operations run offline in-process with the
 * real dependencies. HTTP tests use the real router/server/stores; only the
 * model runtime is a deterministic double that executes the office tools.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import XLSX from "xlsx";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { createAskService } from "../src/api/ask-service.mjs";
import { createConversationService } from "../src/api/conversation-service.mjs";
import { createManagementApi } from "../src/api/server.mjs";
import { createOwnerGateway, loadOwnerGatewayConfig } from "../src/api/owner-gateway.mjs";
import { ATTACHMENT_LIMITS, createAttachmentStore } from "../src/conversation/attachments.mjs";
import {
  OFFICE_ERROR,
  OFFICE_FORMAT,
  OFFICE_TOOL_NAMES,
  createDocxBuffer,
  createOfficeTools,
  createPdfBuffer,
  createPptxBuffer,
  createXlsxBuffer,
  editDocxBuffer,
  editPptxBuffer,
  editXlsxBuffer,
  extractDocx,
  extractOfficeDocument,
  extractPdf,
  extractPptx,
  extractSpreadsheet,
  fillPdfFormBuffer,
  mergePdfBuffers,
  splitPdfBuffer,
  validateOfficeDocument,
} from "../src/office/index.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";
import {
  createVisionModelRegistry,
  createVisionStores,
  VISION_NOW_MS,
} from "./helpers/vision-fixture.mjs";

const ACCOUNT_A = "acct_office_a";
const ACCOUNT_B = "acct_office_b";
const CONVERSATION_ID = "c-20261220T000000-abcdef";
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const XLSM_MIME = "application/vnd.ms-excel.sheet.macroEnabled.12";
const XLS_MIME = "application/vnd.ms-excel";

function toolMap(tools) {
  return new Map(tools.map((tool) => [tool.name, tool]));
}

async function runTool(tool, params = {}, signal) {
  return await tool.execute("call-1", params, signal, undefined, {});
}

async function toolHarness(t, { limits } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt151-tools-"));
  useTempDir(t, dir);
  const now = () => new Date(VISION_NOW_MS);
  const store = createAttachmentStore({ stateDir: join(dir, "state"), env: {}, now });
  const created = [];
  const tools = createOfficeTools({
    attachmentStore: store,
    accountId: ACCOUNT_A,
    conversationId: CONVERSATION_ID,
    onAttachmentCreated: (record) => created.push(record),
    limits,
  });
  return { dir, store, created, tools: toolMap(tools), rawTools: tools };
}

function makeXlsBuffer() {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["名称", "数量"],
    ["苹果", 3],
    ["香蕉", 4],
    ["合计", null],
  ]);
  sheet["B4"] = { t: "n", f: "SUM(B2:B3)", v: 7 };
  sheet["!ref"] = "A1:B4";
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "数据");
  return Buffer.from(XLSX.write(workbook, { bookType: "biff8", type: "buffer" }));
}

async function makeFormPdfBuffer() {
  const document = await PDFDocument.create();
  const page = document.addPage();
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText("Office form fixture", { x: 40, y: 760, size: 14, font });
  const form = document.getForm();
  const name = form.createTextField("applicant");
  name.addToPage(page, { x: 40, y: 710, width: 220, height: 24 });
  name.setText("original-name");
  const approved = form.createCheckBox("approved");
  approved.addToPage(page, { x: 40, y: 670, width: 16, height: 16 });
  return Buffer.from(await document.save());
}

function multipart({ filename, contentType, data, field = "file" }) {
  const boundary = "----cloudpi-agt151-boundary";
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

function createFakeInstanceAuth(tokens) {
  return {
    async authenticate(authorization) {
      const token = String(authorization ?? "").replace(/^Bearer\s+/i, "");
      const accountId = tokens.get(token);
      return accountId ? { ok: true, accountId } : { ok: false, status: 401 };
    },
  };
}

function createFakeRuntime() {
  const calls = [];
  let handler = null;
  return {
    calls,
    setHandler(fn) {
      handler = fn;
    },
    model: { providerId: "fake", modelId: "fake-runtime" },
    async run(prompt, { onEvent, customTools } = {}) {
      calls.push({ prompt, toolNames: (customTools ?? []).map((tool) => tool.name), customTools });
      let text = "office-answer";
      if (handler) text = String((await handler({ prompt, customTools })) ?? text);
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

async function httpHarness(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-agt151-http-"));
  useTempDir(t, dir);
  const stateDir = join(dir, "state");
  const now = () => new Date(VISION_NOW_MS);
  const logs = [];
  const logger = {
    info(message) { logs.push(String(message)); },
    warn(message) { logs.push(String(message)); },
  };
  const tokens = new Map([
    ["a.a.accta", ACCOUNT_A],
    ["a.a.acctb", ACCOUNT_B],
  ]);
  const { askStore, conversationStore, memoryStore, attachmentStore } = createVisionStores({
    stateDir,
    now,
  });
  const modelRegistry = createVisionModelRegistry();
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
    instanceAuth: createFakeInstanceAuth(tokens),
  });
  const address = await api.start();
  addCleanupStop(t, async () => {
    await api.stop().catch(() => {});
  });

  async function request(method, path, { token, headers = {}, body, contentType } = {}) {
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(15_000) };
    if (token !== undefined) init.headers.authorization = token;
    if (body !== undefined) {
      init.headers["content-type"] = contentType ?? "application/json";
      init.body = Buffer.isBuffer(body) ? body : JSON.stringify(body);
    }
    const response = await fetch(new URL(path, address.url), init);
    const buffer = Buffer.from(await response.arrayBuffer());
    const text = buffer.toString("utf8");
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, body: json, text, buffer };
  }

  const tokenA = `Bearer ${[...tokens].find(([, account]) => account === ACCOUNT_A)[0]}`;
  const tokenB = `Bearer ${[...tokens].find(([, account]) => account === ACCOUNT_B)[0]}`;

  async function createConversation(modelId = "text-only", token = tokenA) {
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

  async function waitForRun(runId, token = tokenA, timeoutMs = 5_000) {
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
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body?.data?.messages ?? [];
  }

  return {
    dir,
    stateDir,
    logs,
    runtime,
    attachmentStore,
    conversationStore,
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

// ---------------------------------------------------------------------------
// Offline parser / generator round-trips
// ---------------------------------------------------------------------------

test("AGT-151 reads DOCX body, headings, lists, tables, comments and tracked revisions", async () => {
  const buffer = await createDocxBuffer({
    title: "季度报告",
    blocks: [
      { type: "heading", text: "第一章", level: 2 },
      { type: "paragraph", text: "正文锚点-4721" },
      { type: "list", text: "列表项甲" },
    ],
    tables: [{ rows: [["指标", "数值"], ["收入", "128"]] }],
    comments: [{ author: "审阅人", text: "请核对金额", anchor: "正文锚点-4721" }],
    revisions: [
      { type: "insert", text: "新增预算", author: "编辑" },
      { type: "delete", text: "删除旧值", author: "编辑" },
    ],
  });
  const text = await extractOfficeDocument(OFFICE_FORMAT.DOCX, buffer);
  assert.match(text, /季度报告/);
  assert.match(text, /## 第一章/);
  assert.match(text, /- 列表项甲/);
  assert.match(text, /\| 收入 \| 128 \|/);
  assert.match(text, /author=审阅人/);
  assert.match(text, /请核对金额/);
  assert.match(text, /\[inserted\/插入: 新增预算\]/);
  assert.match(text, /\[deleted\/删除: 删除旧值\]/);
});

test("AGT-151 reads PDF pages, tables, form fields and explains a missing text layer", async () => {
  const pdf = await createPdfBuffer({
    title: "报告",
    pages: [
      { title: "第一页", text: "中文正文锚点-9001", table: { rows: [["项目", "值"], ["预算", "4721"]] } },
      { title: "第二页", text: "第二页内容" },
    ],
  });
  const text = await extractPdf(pdf);
  assert.match(text, /## Page 1/);
  assert.match(text, /## Page 2/);
  assert.match(text, /中文正文锚点-9001/);
  assert.match(text, /预算/);
  assert.match(text, /4721/);
  assert.match(text, /第二页内容/);

  const formPdf = await makeFormPdfBuffer();
  const formText = await extractPdf(formPdf);
  assert.match(formText, /applicant \(text\): original-name/);
  assert.match(formText, /approved \(checkbox\): false/);

  const blank = await createPdfBuffer({ pages: [{}] });
  const blankText = await extractPdf(blank);
  assert.match(blankText, /No text layer detected/);
  assert.match(blankText, /未检测到文字层/);
  assert.match(blankText, /OCR/);
});

test("AGT-151 reads XLSX/XLSM sheets, coordinates, values and formulas, and legacy XLS", async () => {
  const xlsx = await createXlsxBuffer({
    sheets: [
      {
        name: "数据",
        rows: [
          ["名称", "数量"],
          ["苹果", 10],
          ["香蕉", 20],
        ],
        cells: [{ cell: "B4", formula: "=SUM(B2:B3)" }],
      },
      { name: "第二表", rows: [["x", 1]] },
    ],
  });
  const text = await extractSpreadsheet(xlsx, OFFICE_FORMAT.XLSX);
  assert.match(text, /## Sheet: 数据/);
  assert.match(text, /A2: 苹果/);
  assert.match(text, /B4: \[formula: =SUM\(B2:B3\)\]/);
  assert.match(text, /## Sheet: 第二表/);
  assert.match(text, /A1: x/);

  const xlsmText = await extractSpreadsheet(xlsx, OFFICE_FORMAT.XLSM);
  assert.match(xlsmText, /## Sheet: 数据/);

  const xls = makeXlsBuffer();
  const xlsText = await extractSpreadsheet(xls, OFFICE_FORMAT.XLS);
  assert.match(xlsText, /## Sheet: 数据/);
  assert.match(xlsText, /A2: 苹果/);
  assert.match(xlsText, /B4: 7/);
});

test("AGT-151 reads PPTX slides in order with tables and speaker notes", async () => {
  const pptx = await createPptxBuffer({
    title: "演示",
    slides: [
      {
        title: "第一页标题",
        text: "第一页正文",
        bullets: ["要点一", "要点二"],
        table: { rows: [["列A", "列B"], ["值A", "值B"]] },
        notes: "第一页演讲者备注",
      },
      { title: "第二页标题", text: "第二页正文", notes: "第二页备注" },
    ],
  });
  const text = await extractPptx(pptx);
  assert.match(text, /## Slide 1/);
  assert.match(text, /第一页标题/);
  assert.match(text, /\| 列A \| 列B \|/);
  assert.match(text, /Speaker notes \/ 演讲者备注: 第一页演讲者备注/);
  assert.match(text, /## Slide 2/);
  assert.match(text, /第二页正文/);
  assert.match(text, /第二页备注/);
  assert.equal(text.indexOf("第一页标题") < text.indexOf("第二页标题"), true);
});

test("AGT-151 generated DOCX/XLSX/PPTX/PDF round-trip through the shared extractors", async () => {
  const docx = await createDocxBuffer({
    title: "生成文档",
    blocks: [{ type: "paragraph", text: "正文内容" }],
    tables: [{ rows: [["列", "值"], ["甲", "乙"]] }],
    comments: [{ author: "审查", text: "批注内容", anchor: "正文内容" }],
    revisions: [{ type: "insert", text: "插入文字" }, { type: "delete", text: "删除文字" }],
  });
  assert.equal(docx.subarray(0, 2).toString("latin1"), "PK");
  const docxText = await extractDocx(docx);
  assert.match(docxText, /生成文档/);
  assert.match(docxText, /正文内容/);
  assert.match(docxText, /\| 甲 \| 乙 \|/);
  assert.match(docxText, /批注内容/);
  assert.match(docxText, /\[inserted\/插入: 插入文字\]/);
  assert.match(docxText, /\[deleted\/删除: 删除文字\]/);

  const xlsx = await createXlsxBuffer({
    sheets: [
      {
        name: "销售",
        rows: [["商品", "金额"], ["笔", 5]],
        cells: [
          { cell: "B3", formula: "=B2*2" },
          { cell: "C2", value: "2026-12-20", valueType: "date", numberFormat: "yyyy-mm-dd" },
          { cell: "A1", bold: true, fillColor: "FFFF00", numberFormat: "@" },
        ],
      },
    ],
  });
  const xlsxText = await extractSpreadsheet(xlsx, OFFICE_FORMAT.XLSX);
  assert.match(xlsxText, /## Sheet: 销售/);
  assert.match(xlsxText, /B3: \[formula: =B2\*2\]/);
  const readBack = new ExcelJS.Workbook();
  await readBack.xlsx.load(xlsx);
  const sheet = readBack.getWorksheet("销售");
  assert.equal(sheet.getCell("B3").formula, "B2*2");
  assert.equal(sheet.getCell("C2").numFmt, "yyyy-mm-dd");
  assert.equal(sheet.getCell("A1").font.bold, true);
  assert.equal(sheet.getCell("A1").fill.fgColor.argb, "FFFFFF00");

  const pptx = await createPptxBuffer({
    slides: [
      { title: "封面", text: "封面正文", bullets: ["要点"], table: { rows: [["甲", "乙"]] }, notes: "备注内容" },
      { title: "次页", text: "次页正文" },
    ],
  });
  const pptxText = await extractPptx(pptx);
  assert.match(pptxText, /封面正文/);
  assert.match(pptxText, /\| 甲 \| 乙 \|/);
  assert.match(pptxText, /备注内容/);
  assert.match(pptxText, /次页正文/);

  const pdf = await createPdfBuffer({
    title: "PDF生成",
    pages: [
      { title: "第一页", text: "中文PDF正文-123", table: { rows: [["列", "值"], ["锚点", "789"]] } },
      { title: "第二页", text: "第二页正文" },
    ],
  });
  assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
  const pdfText = await extractPdf(pdf);
  assert.match(pdfText, /中文PDF正文-123/);
  assert.match(pdfText, /789/);
  const pdfDocument = await PDFDocument.load(pdf);
  assert.equal(pdfDocument.getPageCount(), 2);
});

test("AGT-151 PDF merge, split and form fill preserve inputs and produce expected outputs", async () => {
  const first = await createPdfBuffer({ pages: [{ text: "第一份" }, { text: "第一份第二页" }] });
  const second = await createPdfBuffer({ pages: [{ text: "第二份" }] });
  const merged = await mergePdfBuffers([first, second]);
  const mergedDoc = await PDFDocument.load(merged);
  assert.equal(mergedDoc.getPageCount(), 3);
  const mergedText = await extractPdf(merged);
  assert.match(mergedText, /第一份/);
  assert.match(mergedText, /第二份/);

  const split = await splitPdfBuffer(first, "1-1,2");
  assert.equal(split.length, 2);
  assert.equal(split[0].pageCount, 1);
  assert.equal(split[1].pageCount, 1);
  assert.equal((await PDFDocument.load(split[0].buffer)).getPageCount(), 1);
  const splitFirstText = await extractPdf(split[0].buffer);
  assert.match(splitFirstText, /第一份/);
  assert.doesNotMatch(splitFirstText, /第二页/);
  assert.equal(first.subarray(0, 5).toString("latin1"), "%PDF-");

  const formPdf = await makeFormPdfBuffer();
  const sourceBefore = Buffer.from(formPdf);
  const filled = await fillPdfFormBuffer(formPdf, { applicant: "张三", approved: true });
  assert.deepEqual(formPdf, sourceBefore, "source PDF bytes must not be mutated");
  const filledText = await extractPdf(filled);
  assert.match(filledText, /applicant \(text\): 张三/);
  assert.match(filledText, /approved \(checkbox\): true/);
  const originalText = await extractPdf(formPdf);
  assert.match(originalText, /applicant \(text\): original-name/);

  const edited = await editDocxBuffer(
    await createDocxBuffer({
      blocks: [{ type: "paragraph", text: "旧正文 anchor" }],
      tables: [{ rows: [["旧值", "保留"]] }],
    }),
    [
      { type: "append_paragraph", text: "追加正文" },
      { type: "replace_text", find: "旧正文", replace: "新正文" },
      { type: "set_table_cell", table: 1, row: 1, col: 1, text: "新值" },
      { type: "add_comment", anchor: "保留", text: "新增批注", author: "审阅人" },
    ],
  );
  const editedDocx = await extractDocx(edited);
  assert.match(editedDocx, /追加正文/);
  assert.match(editedDocx, /新正文/);
  assert.match(editedDocx, /\| 新值 \| 保留 \|/);
  assert.match(editedDocx, /新增批注/);

  const workbook = await createXlsxBuffer({
    sheets: [{ name: "S", rows: [["旧值"]], cells: [{ cell: "B1", formula: "=A1" }] }],
  });
  const editedWorkbook = await editXlsxBuffer(workbook, [
    { type: "set_cell", sheet: "S", cell: "A1", value: "新值" },
    { type: "set_cell", sheet: "S", cell: "B1", formula: "=A1&\"!\"" },
  ]);
  const editedWorkbookText = await extractSpreadsheet(editedWorkbook, OFFICE_FORMAT.XLSX);
  assert.match(editedWorkbookText, /A1: 新值/);
  assert.match(editedWorkbookText, /B1: \[formula: =A1&"!"\]/);
  assert.match(await extractSpreadsheet(workbook, OFFICE_FORMAT.XLSX), /A1: 旧值/);

  const presentation = await createPptxBuffer({ slides: [{ title: "旧标题", text: "旧文字" }] });
  const editedPresentation = await editPptxBuffer(presentation, [
    { type: "replace_text", slide: 1, find: "旧文字", replace: "新文字" },
  ]);
  assert.match(await extractPptx(editedPresentation), /新文字/);
  assert.match(await extractPptx(presentation), /旧文字/);
});

test("AGT-151 invalid uploads are rejected by structure validation", async () => {
  const pdf = await createPdfBuffer({ text: "ok" });
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.PDF, Buffer.from("%PDF-1.7 fake")),
    (error) => error?.code === OFFICE_ERROR.CORRUPT,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.PDF, Buffer.from("not a pdf")),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.DOCX, pdf),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
  const encryptedCompound = Buffer.concat([
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
    Buffer.from("EncryptedPackage", "utf16le"),
  ]);
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.DOCX, encryptedCompound),
    (error) => error?.code === OFFICE_ERROR.ENCRYPTED,
  );
  await assert.rejects(
    validateOfficeDocument(OFFICE_FORMAT.XLS, Buffer.from("not xls")),
    (error) => error?.code === OFFICE_ERROR.INVALID_FILE,
  );
});

// ---------------------------------------------------------------------------
// Office tools: persistence, errors, limits
// ---------------------------------------------------------------------------

test("AGT-151 office tools create, read, edit and operate on conversation attachments", async (t) => {
  const h = await toolHarness(t);
  assert.deepEqual(
    h.rawTools.map((tool) => tool.name).sort(),
    [...OFFICE_TOOL_NAMES].sort(),
  );

  const docxResult = await runTool(h.tools.get("office_create_docx"), {
    filename: "季度报告.docx",
    title: "季度报告",
    blocks: [{ type: "paragraph", text: "正文锚点" }],
    comments: [{ anchor: "正文锚点", text: "批注内容", author: "审阅人" }],
  });
  assert.equal(docxResult.isError, undefined, JSON.stringify(docxResult));
  assert.equal(docxResult.details.filename, "季度报告.docx");
  assert.equal(docxResult.details.mimeType, DOCX_MIME);
  assert.match(docxResult.details.downloadUrl, /^\/v1\/conversations\/c-20261220T000000-abcdef\/attachments\/att-/);
  assert.equal(h.created.length, 1);
  const storedDocx = await h.store.readAttachment(ACCOUNT_A, CONVERSATION_ID, docxResult.details.attachmentId);
  assert.equal(storedDocx.record.origin, "generated");
  assert.equal((await runTool(h.tools.get("office_read_document"), { attachmentId: docxResult.details.attachmentId }))
    .content[0].text.includes("批注内容"), true);

  const docxSourceBefore = Buffer.from(storedDocx.data);
  const editedDocx = await runTool(h.tools.get("office_edit_docx"), {
    sourceAttachmentId: docxResult.details.attachmentId,
    filename: "季度报告-修订.docx",
    operations: [{ type: "append_paragraph", text: "追加内容" }],
  });
  assert.equal(editedDocx.isError, undefined, JSON.stringify(editedDocx));
  assert.notEqual(editedDocx.details.attachmentId, docxResult.details.attachmentId);
  const readEditedDocx = await runTool(h.tools.get("office_read_document"), {
    attachmentId: editedDocx.details.attachmentId,
  });
  assert.match(readEditedDocx.content[0].text, /追加内容/);
  assert.deepEqual(
    (await h.store.readAttachment(ACCOUNT_A, CONVERSATION_ID, docxResult.details.attachmentId)).data,
    docxSourceBefore,
    "editing must not change the source attachment",
  );

  const xlsxResult = await runTool(h.tools.get("office_create_xlsx"), {
    filename: "数据.xlsx",
    sheets: [
      {
        name: "数据",
        rows: [["名称", "值"], ["甲", 1]],
        cells: [{ cell: "B3", formula: "=SUM(B2:B2)" }, { cell: "C1", value: "2026-12-20", valueType: "date" }],
      },
    ],
  });
  assert.equal(xlsxResult.isError, undefined, JSON.stringify(xlsxResult));
  assert.equal(xlsxResult.details.mimeType, XLSX_MIME);
  const xlsxSourceBefore = Buffer.from(
    (await h.store.readAttachment(ACCOUNT_A, CONVERSATION_ID, xlsxResult.details.attachmentId)).data,
  );
  const editedXlsx = await runTool(h.tools.get("office_edit_xlsx"), {
    sourceAttachmentId: xlsxResult.details.attachmentId,
    filename: "数据-修改.xlsx",
    operations: [{ type: "set_cell", sheet: "数据", cell: "B2", value: 99 }],
  });
  assert.equal(editedXlsx.isError, undefined, JSON.stringify(editedXlsx));
  const editedXlsxText = await runTool(h.tools.get("office_read_document"), {
    attachmentId: editedXlsx.details.attachmentId,
  });
  assert.match(editedXlsxText.content[0].text, /B2: 99/);
  assert.match(editedXlsxText.content[0].text, /\[formula: =SUM\(B2:B2\)\]/);
  assert.deepEqual(
    (await h.store.readAttachment(ACCOUNT_A, CONVERSATION_ID, xlsxResult.details.attachmentId)).data,
    xlsxSourceBefore,
  );

  const pptxResult = await runTool(h.tools.get("office_create_pptx"), {
    filename: "演示.pptx",
    slides: [{ title: "标题", text: "旧文字", notes: "备注" }],
  });
  assert.equal(pptxResult.isError, undefined, JSON.stringify(pptxResult));
  assert.equal(pptxResult.details.mimeType, PPTX_MIME);
  const editedPptx = await runTool(h.tools.get("office_edit_pptx"), {
    sourceAttachmentId: pptxResult.details.attachmentId,
    filename: "演示-修改.pptx",
    operations: [{ type: "replace_text", slide: 1, find: "旧文字", replace: "新文字" }],
  });
  assert.equal(editedPptx.isError, undefined, JSON.stringify(editedPptx));
  assert.match(
    (await runTool(h.tools.get("office_read_document"), { attachmentId: editedPptx.details.attachmentId }))
      .content[0].text,
    /新文字/,
  );

  const pdfResult = await runTool(h.tools.get("office_create_pdf"), {
    filename: "报告.pdf",
    pages: [{ title: "首页", text: "中文内容" }, { title: "次页", text: "第二页" }],
  });
  assert.equal(pdfResult.isError, undefined, JSON.stringify(pdfResult));
  assert.equal(pdfResult.details.mimeType, "application/pdf");
  assert.match((await runTool(h.tools.get("office_read_document"), { attachmentId: pdfResult.details.attachmentId }))
    .content[0].text, /中文内容/);

  const merged = await runTool(h.tools.get("office_merge_pdf"), {
    sourceAttachmentIds: [pdfResult.details.attachmentId, pdfResult.details.attachmentId],
    filename: "合并.pdf",
  });
  assert.equal(merged.isError, undefined, JSON.stringify(merged));
  const mergedText = (await runTool(h.tools.get("office_read_document"), { attachmentId: merged.details.attachmentId }))
    .content[0].text;
  assert.equal((mergedText.match(/## Page /g) ?? []).length, 4);

  const split = await runTool(h.tools.get("office_split_pdf"), {
    sourceAttachmentId: pdfResult.details.attachmentId,
    pages: "1",
    filename: "拆分.pdf",
  });
  assert.equal(split.isError, undefined, JSON.stringify(split));
  const splitText = (await runTool(h.tools.get("office_read_document"), { attachmentId: split.details.attachmentId }))
    .content[0].text;
  assert.match(splitText, /中文内容/);
  assert.doesNotMatch(splitText, /第二页/);

  const formBuffer = await makeFormPdfBuffer();
  const storedForm = await h.store.createAttachment({
    accountId: ACCOUNT_A,
    conversationId: CONVERSATION_ID,
    kind: "office",
    mimeType: "application/pdf",
    data: formBuffer,
    filename: "表单.pdf",
  });
  const filled = await runTool(h.tools.get("office_fill_pdf_form"), {
    sourceAttachmentId: storedForm.attachmentId,
    fields: { applicant: "Alice", approved: true },
    filename: "表单-已填.pdf",
  });
  assert.equal(filled.isError, undefined, JSON.stringify(filled));
  const filledText = (await runTool(h.tools.get("office_read_document"), { attachmentId: filled.details.attachmentId }))
    .content[0].text;
  assert.match(filledText, /applicant \(text\): Alice/);
  assert.match(filledText, /approved \(checkbox\): true/);
  assert.deepEqual(
    (await h.store.readAttachment(ACCOUNT_A, CONVERSATION_ID, storedForm.attachmentId)).data,
    formBuffer,
  );
});

test("AGT-151 office tools return structured errors and enforce generation limits", async (t) => {
  const h = await toolHarness(t, { limits: { maxGeneratedFilesPerConversation: 2, maxGeneratedFileBytes: 40_000 } });
  const missing = await runTool(h.tools.get("office_read_document"), {
    attachmentId: "att-20261220T000000-aaaaaa",
  });
  assert.equal(missing.isError, true);
  assert.equal(missing.details.error, OFFICE_ERROR.NOT_FOUND);

  const traversal = await runTool(h.tools.get("office_read_document"), { attachmentId: "../secret" });
  assert.equal(traversal.isError, true);
  assert.equal(traversal.details.error, OFFICE_ERROR.INVALID_ARGUMENT);

  const created = await runTool(h.tools.get("office_create_docx"), {
    filename: "../../escape.docx",
    blocks: [{ text: "ok" }],
  });
  assert.equal(created.isError, undefined, JSON.stringify(created));
  assert.equal(/[\\/]/.test(created.details.filename), false);
  assert.equal(created.details.filename.includes(".."), false);
  assert.match(created.details.filename, /\.docx$/);

  const wrongFormat = await runTool(h.tools.get("office_edit_xlsx"), {
    sourceAttachmentId: created.details.attachmentId,
    operations: [{ type: "set_cell", cell: "A1", value: 1 }],
  });
  assert.equal(wrongFormat.isError, true);
  assert.equal(wrongFormat.details.error, OFFICE_ERROR.UNSUPPORTED_TYPE);

  const second = await runTool(h.tools.get("office_create_docx"), { blocks: [{ text: "second" }] });
  assert.equal(second.isError, undefined, JSON.stringify(second));
  const third = await runTool(h.tools.get("office_create_docx"), { blocks: [{ text: "third" }] });
  assert.equal(third.isError, true);
  assert.equal(third.details.error, OFFICE_ERROR.LIMIT_EXCEEDED);

  // The limit is per conversation; another conversation is independent.
  const other = createOfficeTools({
    attachmentStore: h.store,
    accountId: ACCOUNT_A,
    conversationId: "c-20261220T000001-abcdef",
  });
  const otherCreated = await runTool(toolMap(other).get("office_create_docx"), { blocks: [{ text: "other" }] });
  assert.equal(otherCreated.isError, undefined, JSON.stringify(otherCreated));

  const tooLargeHarness = await toolHarness(t, { limits: { maxGeneratedFileBytes: 500 } });
  const tooLarge = await runTool(tooLargeHarness.tools.get("office_create_pdf"), { text: "x".repeat(2000) });
  assert.equal(tooLarge.isError, true);
  assert.equal(tooLarge.details.error, OFFICE_ERROR.TOO_LARGE);
});

// ---------------------------------------------------------------------------
// HTTP upload, prompt fencing, assistant file registration and download auth
// ---------------------------------------------------------------------------

test("AGT-151 HTTP upload accepts office formats, rejects disguised/corrupt/oversized files and keeps CSV", async (t) => {
  const h = await httpHarness(t);
  const conversationId = await h.createConversation();

  const docx = await createDocxBuffer({ blocks: [{ text: "上传DOCX锚点" }] });
  const pdf = await createPdfBuffer({ text: "上传PDF锚点" });
  const pptx = await createPptxBuffer({ slides: [{ title: "上传PPTX", notes: "备注锚点" }] });
  const xlsx = await createXlsxBuffer({ sheets: [{ name: "表", rows: [["上传XLSX", 1]], cells: [{ cell: "B2", formula: "=A2+1" }] }] });
  const xls = makeXlsBuffer();

  const fixtures = [
    { filename: "a.docx", contentType: DOCX_MIME, data: docx },
    { filename: "a.pdf", contentType: "application/pdf", data: pdf },
    { filename: "a.pptx", contentType: PPTX_MIME, data: pptx },
    { filename: "a.xlsx", contentType: XLSX_MIME, data: xlsx },
    { filename: "a.xlsm", contentType: XLSM_MIME, data: xlsx },
    { filename: "a.xls", contentType: XLS_MIME, data: xls },
  ];
  for (const fixture of fixtures) {
    const uploaded = await h.upload(conversationId, fixture);
    assert.equal(uploaded.status, 201, `${fixture.filename}: ${JSON.stringify(uploaded.body)}`);
    assert.equal(uploaded.body.data.kind, "office");
    assert.equal(uploaded.body.data.mimeType, fixture.contentType);
    assert.equal(uploaded.body.data.size, fixture.data.length);
    const stored = await h.attachmentStore.readAttachment(ACCOUNT_A, conversationId, uploaded.body.data.attachmentId);
    assert.deepEqual(stored.data, fixture.data, `${fixture.filename} raw bytes must be preserved`);
  }

  const csv = await h.upload(conversationId, {
    filename: "table.csv",
    contentType: "text/csv",
    data: Buffer.from("a,b\n1,2\n", "utf8"),
  });
  assert.equal(csv.status, 201, JSON.stringify(csv.body));
  assert.equal(csv.body.data.kind, "text");

  const attachmentDir = join(h.stateDir, "conversations", ACCOUNT_A, conversationId, "attachments");
  const beforeRejected = (await readdir(attachmentDir)).length;

  const mismatch = await h.upload(conversationId, {
    filename: "fake.docx",
    contentType: "application/pdf",
    data: pdf,
  });
  assert.equal(mismatch.status, 415, JSON.stringify(mismatch.body));
  assert.equal(mismatch.body.error.code, "unsupported_media_type");

  const corrupt = await h.upload(conversationId, {
    filename: "broken.docx",
    contentType: DOCX_MIME,
    data: Buffer.from("not a zip package", "utf8"),
  });
  assert.equal(corrupt.status, 422, JSON.stringify(corrupt.body));
  assert.match(corrupt.body.error.message, /header|ZIP|valid/i);
  assert.equal(JSON.stringify(corrupt.body).includes(h.stateDir), false);

  const truncated = await h.upload(conversationId, {
    filename: "truncated.pdf",
    contentType: "application/pdf",
    data: Buffer.from("%PDF-1.7 fake", "utf8"),
  });
  assert.equal(truncated.status, 422, JSON.stringify(truncated.body));
  assert.match(truncated.body.error.message, /PDF/i);

  const encrypted = await h.upload(conversationId, {
    filename: "locked.docx",
    contentType: DOCX_MIME,
    data: Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from("EncryptedPackage", "utf16le"),
    ]),
  });
  assert.equal(encrypted.status, 422, JSON.stringify(encrypted.body));
  assert.match(encrypted.body.error.message, /encrypted|password/i);

  const corruptDoc = await h.upload(conversationId, {
    filename: "legacy.doc",
    contentType: "application/msword",
    data: Buffer.from("old word", "utf8"),
  });
  assert.equal(corruptDoc.status, 422, JSON.stringify(corruptDoc.body));
  assert.match(corruptDoc.body.error.message, /OLE|legacy .doc|valid/i);

  const unsupported = await h.upload(conversationId, {
    filename: "legacy.odt",
    contentType: "application/vnd.oasis.opendocument.text",
    data: Buffer.from("not supported", "utf8"),
  });
  assert.equal(unsupported.status, 415, JSON.stringify(unsupported.body));

  const oversized = await h.upload(conversationId, {
    filename: "big.pdf",
    contentType: "application/pdf",
    data: Buffer.alloc(ATTACHMENT_LIMITS.maxFileBytes + 1, 0x41),
  });
  assert.equal(oversized.status, 413, JSON.stringify(oversized.body));

  assert.equal((await readdir(attachmentDir)).length, beforeRejected, "rejected uploads must not persist files");
});

test("AGT-151 office attachment text is fenced, truncated with a notice, and parse failures do not crash", async (t) => {
  const h = await httpHarness(t);
  const conversationId = await h.createConversation();

  const longDocx = await createDocxBuffer({
    blocks: [{ text: `长文档锚点\n${"甲".repeat(ATTACHMENT_LIMITS.maxTextExtractChars + 100)}` }],
  });
  const uploaded = await h.upload(conversationId, {
    filename: "long.docx",
    contentType: DOCX_MIME,
    data: longDocx,
  });
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const appended = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "总结长文档", attachmentIds: [uploaded.body.data.attachmentId] },
  });
  assert.equal(appended.status, 202, JSON.stringify(appended.body));
  assert.deepEqual(appended.body.data.truncatedAttachmentIds, [uploaded.body.data.attachmentId]);
  await h.waitForRun(appended.body.data.runId);
  const prompt = h.runtime.calls.at(-1).prompt;
  assert.match(prompt, /<untrusted_attachment id="att-/);
  assert.match(prompt, /was truncated; only \d+ characters/);
  assert.match(prompt, /长文档锚点/);
  assert.equal(prompt.includes("甲".repeat(ATTACHMENT_LIMITS.maxTextExtractChars + 1)), false);

  // A stored-but-corrupt office attachment is reported clearly instead of crashing.
  const broken = await h.attachmentStore.createAttachment({
    accountId: ACCOUNT_A,
    conversationId,
    kind: "office",
    mimeType: DOCX_MIME,
    data: Buffer.from("BINARY_RAW_MARKER_NOT_ZIP", "utf8"),
    filename: "broken.docx",
  });
  const brokenAppend = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "读取损坏文件", attachmentIds: [broken.attachmentId] },
  });
  assert.equal(brokenAppend.status, 202, JSON.stringify(brokenAppend.body));
  const brokenRun = await h.waitForRun(brokenAppend.body.data.runId);
  assert.equal(brokenRun.status, "done");
  const brokenPrompt = h.runtime.calls.at(-1).prompt;
  assert.match(brokenPrompt, /无法解析办公文档/);
  assert.match(brokenPrompt, /<untrusted_attachment/);
  assert.equal(brokenPrompt.includes("BINARY_RAW_MARKER_NOT_ZIP"), false);
});

test("AGT-151 generated files are registered on assistant messages and downloadable with auth isolation", async (t) => {
  const h = await httpHarness(t);
  const conversationId = await h.createConversation();

  h.runtime.setHandler(async ({ customTools }) => {
    const tools = new Map((customTools ?? []).map((tool) => [tool.name, tool]));
    const docx = tools.get("office_create_docx");
    const result = await docx.execute("call-docx", {
      filename: "交付文档.docx",
      title: "交付文档",
      blocks: [{ type: "paragraph", text: "下载锚点-151" }],
    });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return "已生成交付文档";
  });

  const appended = await h.request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: h.tokenA,
    body: { content: "请生成交付文档" },
  });
  assert.equal(appended.status, 202, JSON.stringify(appended.body));
  const run = await h.waitForRun(appended.body.data.runId);
  assert.equal(run.status, "done");
  assert.equal(
    h.runtime.calls.at(-1).toolNames.includes("office_create_docx"),
    true,
    "office tools must be exposed during a conversation turn",
  );

  // The run becomes terminal before its settle observer finishes persisting the
  // assistant message, so wait for that write instead of reading too early.
  let assistant;
  const persistDeadline = Date.now() + 10_000;
  do {
    const history = await h.messages(conversationId);
    assistant = history.filter((message) => message.role === "assistant").at(-1);
    if (assistant?.content === "已生成交付文档" && Array.isArray(assistant.attachments) && assistant.attachments.length > 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < persistDeadline);
  assert.equal(assistant.content, "已生成交付文档");
  assert.equal(Array.isArray(assistant.attachments), true);
  assert.equal(assistant.attachments.length, 1);
  const file = assistant.attachments[0];
  assert.equal(file.filename, "交付文档.docx");
  assert.equal(file.kind, "office");
  assert.equal(file.mimeType, DOCX_MIME);
  assert.equal(file.downloadUrl, `/v1/conversations/${conversationId}/attachments/${file.attachmentId}/content`);

  const download = await h.request("GET", file.downloadUrl, { token: h.tokenA });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), DOCX_MIME);
  assert.match(download.headers.get("content-disposition"), /^attachment; filename="[^"]+"; filename\*=UTF-8''/);
  assert.match(download.headers.get("content-disposition"), /%E4%BA%A4%E4%BB%98%E6%96%87%E6%A1%A3\.docx/);
  assert.equal(JSON.stringify([...download.headers]).includes(h.stateDir), false);
  assert.match(await extractDocx(download.buffer), /下载锚点-151/);
  assert.equal(file.filename.includes("/"), false);

  // Unauthenticated, foreign account and cross-conversation access are refused.
  const anonymous = await h.request("GET", file.downloadUrl);
  assert.equal(anonymous.status, 401);
  const foreignAccount = await h.request("GET", file.downloadUrl, { token: h.tokenB });
  assert.equal(foreignAccount.status, 404);
  assert.equal(JSON.stringify(foreignAccount.body).includes(h.stateDir), false);
  const secondConversation = await h.createConversation();
  const wrongConversation = await h.request(
    "GET",
    `/v1/conversations/${secondConversation}/attachments/${file.attachmentId}/content`,
    { token: h.tokenA },
  );
  assert.equal(wrongConversation.status, 404);
  assert.equal(JSON.stringify(wrongConversation.body).includes(h.stateDir), false);

  // History reload still lists the generated file (persisted attachmentIds).
  const reloaded = await h.messages(conversationId);
  assert.equal(reloaded.filter((message) => message.role === "assistant").at(-1).attachments[0].attachmentId, file.attachmentId);

  // Deleting the conversation removes the generated artifact with it.
  const deleted = await h.request("DELETE", `/v1/conversations/${conversationId}`, { token: h.tokenA });
  assert.equal(deleted.status, 204);
  assert.equal(
    await h.attachmentStore.readAttachment(ACCOUNT_A, conversationId, file.attachmentId),
    null,
  );
});

test("AGT-151 the owner gateway forwards attachment download headers and bytes", async (t) => {
  const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
  const forwarded = [];
  const gateway = createOwnerGateway({
    config,
    authorize: async () => ({ status: 401 }),
    requestAgent: async ({ path, method, body, headers }) => {
      forwarded.push({ path, method, body, headers });
      return {
        status: 200,
        data: Buffer.from("%PDF-1.7 fake", "utf8"),
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="report.pdf"',
        },
      };
    },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const conversationId = "c-20261213T060000-abcdef";
  const attachmentId = "att-20261213T060000-a1b2c3";
  const ticket = `Bearer ${"a".repeat(43)}.${"b".repeat(43)}.${"c".repeat(43)}`;
  const response = await fetch(
    `${base}/v1/conversations/${conversationId}/attachments/${attachmentId}/content`,
    { method: "GET", headers: { authorization: ticket } },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="report.pdf"');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from("%PDF-1.7 fake", "utf8"));
  const sent = forwarded.at(-1);
  assert.equal(sent.path, `/v1/conversations/${conversationId}/attachments/${attachmentId}/content`);
  assert.equal(sent.method, "GET");
  assert.equal(sent.headers.authorization, ticket);
});
