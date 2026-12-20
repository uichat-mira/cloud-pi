/**
 * PDF reading, generation and operations (AGT-151).
 *
 * - text + best-effort tabular layout: pdfjs-dist legacy build (pure JS);
 * - AcroForm field values: pdf-lib;
 * - generation: PDFKit with the bundled Noto Sans Hans (OFL) font so Chinese
 *   text renders and extracts without any system font/binary;
 * - merge / split / form fill: pdf-lib.
 */
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import fontkit from "@pdf-lib/fontkit";
import PDFDocumentKit from "pdfkit";
import {
  PDFDocument,
  PDFTextField,
  PDFCheckBox,
  PDFDropdown,
  PDFRadioGroup,
  PDFOptionList,
} from "pdf-lib";
import { OFFICE_ERROR, OfficeError, mapOfficeError } from "./errors.mjs";
import { OFFICE_LIMITS } from "./formats.mjs";
import { TextBuilder } from "./xml.mjs";

const require = createRequire(import.meta.url);

function bundledFontPath(fileName) {
  const entry = require.resolve("@embedpdf/fonts-sc");
  return path.join(path.dirname(entry), "..", "fonts", fileName);
}

async function loadPdfLibDocument(data, { message = "PDF document is corrupt or could not be parsed" } = {}) {
  try {
    return await PDFDocument.load(data, { ignoreEncryption: false, updateMetadata: false });
  } catch (error) {
    const mapped = mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message });
    if (mapped.code === OFFICE_ERROR.ENCRYPTED) {
      throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "PDF document is encrypted or password-protected");
    }
    if (Buffer.isBuffer(data) && data.includes(Buffer.from("/Encrypt"))) {
      throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "PDF document is encrypted or password-protected");
    }
    throw new OfficeError(OFFICE_ERROR.CORRUPT, message);
  }
}

function readFormFields(pdfDocument) {
  const fields = [];
  let form;
  try {
    form = pdfDocument.getForm();
  } catch {
    return fields;
  }
  const all = form.getFields();
  for (const field of all.slice(0, OFFICE_LIMITS.maxPdfFormFields)) {
    let name = "";
    try {
      name = field.getName();
    } catch {
      name = "";
    }
    let type = "unknown";
    let value = "";
    try {
      if (field instanceof PDFTextField) {
        type = "text";
        value = field.getText() ?? "";
      } else if (field instanceof PDFCheckBox) {
        type = "checkbox";
        value = field.isChecked() ? "true" : "false";
      } else if (field instanceof PDFDropdown) {
        type = "dropdown";
        value = field.getSelected().join(", ");
      } else if (field instanceof PDFRadioGroup) {
        type = "radio";
        value = field.getSelected() ?? "";
      } else if (field instanceof PDFOptionList) {
        type = "optionlist";
        value = field.getSelected().join(", ");
      } else if (typeof field.constructor?.name === "string") {
        type = field.constructor.name;
      }
    } catch {
      value = "";
    }
    fields.push({ name, type, value });
  }
  return fields;
}

function groupPdfTextItems(items) {
  const lines = [];
  let current = [];
  let currentY = null;
  let currentHeight = 10;

  function flush() {
    if (current.length === 0) return;
    current.sort((a, b) => a.x - b.x);
    let line = "";
    let previousEnd = null;
    for (const item of current) {
      let text = item.str;
      if (text.length === 0) continue;
      if (previousEnd !== null) {
        const gap = item.x - previousEnd;
        const threshold = Math.max(4, currentHeight * 0.35);
        if (gap > threshold) {
          if (!line.endsWith("\t")) line += "\t";
        } else if (
          !/\s$/.test(line) &&
          !/^\s/.test(text) &&
          /[A-Za-z0-9]$/.test(line) &&
          /^[A-Za-z0-9]/.test(text)
        ) {
          line += " ";
        }
      }
      line += text;
      const width = Number.isFinite(item.width) ? item.width : 0;
      previousEnd = item.x + width;
    }
    line = line.replace(/[ \t]+$/g, "");
    if (line.trim().length > 0) lines.push(line);
    current = [];
  }

  for (const item of items) {
    const rawStr = typeof item.str === "string" ? item.str : "";
    const transform = Array.isArray(item.transform) ? item.transform : [];
    const x = Number.isFinite(transform[4]) ? transform[4] : 0;
    const y = Number.isFinite(transform[5]) ? transform[5] : 0;
    const height = Number.isFinite(item.height) ? item.height : currentHeight || 10;
    if (currentY !== null && Math.abs(y - currentY) > Math.max(2, height * 0.45)) {
      flush();
      currentY = null;
    }
    if (currentY === null) {
      currentY = y;
      currentHeight = height;
    } else {
      currentHeight = Math.max(currentHeight, height);
    }
    if (rawStr.length > 0) current.push({ str: rawStr, x, width: Number.isFinite(item.width) ? item.width : 0 });
    if (item.hasEOL) {
      flush();
      currentY = null;
    }
  }
  flush();
  return lines;
}

/** Extract per-page text, best-effort table columns and AcroForm fields. */
export async function extractPdf(data) {
  if (!Buffer.isBuffer(data) || data.length < 5 || data.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "file does not contain a PDF header");
  }
  const libDoc = await loadPdfLibDocument(data);
  const formFields = readFormFields(libDoc);
  let pdfjs;
  let pdfjsDocument = null;
  try {
    pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument({
      data: Uint8Array.from(data),
      disableFontFace: true,
      useSystemFonts: false,
      isEvalSupported: false,
      verbosity: 0,
    });
    pdfjsDocument = await loadingTask.promise;
  } catch (error) {
    const name = String(error?.name ?? "");
    const message = String(error?.message ?? "");
    if (/password/i.test(name) || /password|encrypt/i.test(message)) {
      throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "PDF document is encrypted or password-protected");
    }
    throw new OfficeError(OFFICE_ERROR.CORRUPT, "PDF document is corrupt or could not be parsed");
  }

  try {
    const builder = new TextBuilder();
    const pageCount = pdfjsDocument.numPages;
    let anyText = false;
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      if (pageNumber > OFFICE_LIMITS.maxPdfPages) {
        builder.line(`[truncated: PDF has more than ${OFFICE_LIMITS.maxPdfPages} pages]`);
        break;
      }
      if (builder.truncated) break;
      const page = await pdfjsDocument.getPage(pageNumber);
      const textContent = await page.getTextContent();
      const lines = groupPdfTextItems(textContent.items ?? []);
      builder.line(`## Page ${pageNumber} / 第 ${pageNumber} 页`);
      if (lines.length === 0) {
        builder.line("[no text detected on this page / 此页未检测到文字]");
      } else {
        anyText = true;
        for (const line of lines) builder.line(line);
      }
    }
    if (!anyText) {
      builder.line(
        "[未检测到文字层：该 PDF 没有可提取的文字（未执行 OCR）。 / No text layer detected; no text was extracted (OCR is not supported).]",
      );
    }
    if (formFields.length > 0) {
      builder.line("");
      builder.line("## Form fields / 表单字段");
      for (const field of formFields) {
        builder.line(`- ${field.name} (${field.type}): ${field.value !== "" ? field.value : "(empty)"}`);
      }
    }
    return builder.toString();
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "PDF document text extraction failed" });
  } finally {
    try {
      await pdfjsDocument?.destroy();
    } catch {
      // Best-effort cleanup; the extraction result is already decided.
    }
  }
}

function contentWidthOf(doc) {
  return doc.page.width - doc.page.margins.left - doc.page.margins.right;
}

function renderPdfTable(doc, rows, { header = true } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  const columns = Math.max(...rows.map((row) => (Array.isArray(row) ? row.length : 0)));
  if (columns === 0) return;
  const contentWidth = contentWidthOf(doc);
  const columnWidth = contentWidth / columns;
  const left = doc.page.margins.left;
  const bottom = doc.page.height - doc.page.margins.bottom;
  const fontSize = 10;
  const padding = 4;

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = Array.isArray(rows[rowIndex]) ? rows[rowIndex] : [];
    const cells = Array.from({ length: columns }, (_, index) => String(row[index] ?? ""));
    const isHeader = header && rowIndex === 0;
    doc.font(isHeader ? "bold" : "regular").fontSize(fontSize);
    let maxHeight = fontSize + 4;
    for (const cell of cells) {
      const height = doc.heightOfString(cell, { width: columnWidth - padding * 2 });
      if (height > maxHeight) maxHeight = height;
    }
    const rowHeight = Math.max(20, maxHeight + padding * 2);
    if (doc.y + rowHeight > bottom) {
      doc.addPage();
    }
    const top = doc.y;
    for (let columnIndex = 0; columnIndex < columns; columnIndex += 1) {
      const x = left + columnIndex * columnWidth;
      doc.save();
      doc.lineWidth(0.5).strokeColor("#B0B8C4");
      doc.rect(x, top, columnWidth, rowHeight).stroke();
      doc.font(isHeader ? "bold" : "regular").fontSize(fontSize).fillColor("#222222");
      doc.text(cells[columnIndex], x + padding, top + padding, {
        width: columnWidth - padding * 2,
        height: rowHeight - padding * 2,
      });
      doc.restore();
    }
    doc.x = left;
    doc.y = top + rowHeight + 6;
  }
  doc.x = left;
  doc.moveDown(0.5);
}

function validatePdfPages(input) {
  const hasPages = Array.isArray(input.pages) && input.pages.length > 0;
  const pages = hasPages
    ? input.pages
    : [
        {
          title: typeof input.title === "string" ? input.title : "",
          text: typeof input.text === "string" ? input.text : "",
          table: input.table,
        },
      ];
  if (pages.length > OFFICE_LIMITS.maxPdfPages) {
    throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `PDF has too many pages (max ${OFFICE_LIMITS.maxPdfPages})`);
  }
  let totalChars = 0;
  const normalized = pages.map((page, index) => {
    if (!page || typeof page !== "object") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `page ${index + 1} must be an object`);
    }
    const title = typeof page.title === "string" ? page.title : "";
    let text = typeof page.text === "string" ? page.text : "";
    if (Array.isArray(page.paragraphs)) {
      const joined = page.paragraphs.map((entry) => String(entry ?? "")).join("\n");
      text = text ? `${text}\n${joined}` : joined;
    }
    totalChars += title.length + text.length;
    let table = null;
    if (page.table !== undefined && page.table !== null) {
      if (typeof page.table !== "object" || !Array.isArray(page.table.rows) || page.table.rows.length === 0) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `page ${index + 1} table requires non-empty rows`);
      }
      if (page.table.rows.length > OFFICE_LIMITS.maxTableRows) {
        throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `page ${index + 1} table has too many rows`);
      }
      const rows = page.table.rows.map((row) => {
        if (!Array.isArray(row) || row.length === 0) {
          throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `page ${index + 1} table row must be non-empty`);
        }
        if (row.length > OFFICE_LIMITS.maxTableColumns) {
          throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `page ${index + 1} table has too many columns`);
        }
        return row.map((cell) => String(cell ?? ""));
      });
      table = { rows, header: page.table.header !== false };
    }
    return { title, text, table };
  });
  if (totalChars > OFFICE_LIMITS.maxInputTextChars) {
    throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "PDF input exceeds the text limit");
  }
  if (
    hasPages &&
    typeof input.title === "string" &&
    input.title.length > 0 &&
    normalized.length > 0 &&
    !normalized[0].title
  ) {
    normalized[0].title = input.title;
  }
  return normalized;
}

/** Generate a multi-page PDF with Chinese-capable embedded font and tables. */
export async function createPdfBuffer(input = {}) {
  const pages = validatePdfPages(input);
  let regularFont;
  let boldFont;
  try {
    regularFont = bundledFontPath("NotoSansHans-Regular.otf");
    boldFont = bundledFontPath("NotoSansHans-Bold.otf");
  } catch {
    throw new OfficeError(OFFICE_ERROR.GENERATION_FAILED, "bundled Chinese PDF font is unavailable");
  }
  try {
    const doc = new PDFDocumentKit({
      size: "A4",
      margin: 48,
      info: {
        Title: typeof input.title === "string" ? input.title : "",
        Author: "Cloud Pi",
      },
    });
    doc.registerFont("regular", regularFont);
    doc.registerFont("bold", boldFont);
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    const finished = new Promise((resolve, reject) => {
      doc.on("end", resolve);
      doc.on("error", reject);
    });
    for (let index = 0; index < pages.length; index += 1) {
      if (index > 0) doc.addPage();
      const page = pages[index];
      if (page.title) {
        doc.font("bold").fontSize(20).fillColor("#1F2D3D").text(page.title, { width: contentWidthOf(doc) });
        doc.moveDown(0.6);
      }
      if (page.text) {
        doc.font("regular").fontSize(12).fillColor("#222222").text(page.text, {
          width: contentWidthOf(doc),
          lineGap: 3,
        });
        doc.moveDown(0.6);
      }
      if (page.table) renderPdfTable(doc, page.table.rows, { header: page.table.header });
    }
    doc.end();
    await finished;
    return Buffer.concat(chunks);
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "PDF generation failed" });
  }
}

/** Merge PDFs in input order; input buffers are not modified. */
export async function mergePdfBuffers(buffers) {
  if (!Array.isArray(buffers) || buffers.length === 0) {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "at least one PDF input is required");
  }
  try {
    const output = await PDFDocument.create({ updateMetadata: false });
    for (let index = 0; index < buffers.length; index += 1) {
      const source = await loadPdfLibDocument(buffers[index], {
        message: `PDF input ${index + 1} is corrupt or could not be parsed`,
      });
      const pages = await output.copyPages(source, source.getPageIndices());
      for (const page of pages) output.addPage(page);
    }
    return Buffer.from(await output.save());
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "PDF merge failed" });
  }
}

function normalizeRanges(rangesOrSpec) {
  let ranges = rangesOrSpec;
  if (typeof ranges === "string") {
    const trimmed = ranges.trim();
    if (!trimmed) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "pages range must not be empty");
    ranges = trimmed.split(",").map((part) => {
      const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
      if (!match) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `invalid page range: ${part.trim()}`);
      }
      const start = Number(match[1]);
      const end = match[2] === undefined ? start : Number(match[2]);
      return { start, end };
    });
  }
  if (!Array.isArray(ranges) || ranges.length === 0) {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "at least one page range is required");
  }
  return ranges.map((range, index) => {
    if (Array.isArray(range)) {
      return { start: range[0], end: range[1] ?? range[0] };
    }
    if (!range || typeof range !== "object") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `page range ${index + 1} is invalid`);
    }
    return {
      start: range.start ?? range.from,
      end: range.end ?? range.to ?? range.start ?? range.from,
    };
  });
}

/**
 * Split a PDF into one new document per requested 1-based inclusive range.
 * Returns `[{ buffer, start, end, pageCount }]`.
 */
export async function splitPdfBuffer(data, rangesOrSpec) {
  const ranges = normalizeRanges(rangesOrSpec);
  const source = await loadPdfLibDocument(data, { message: "source PDF is corrupt or could not be parsed" });
  const totalPages = source.getPageCount();
  const results = [];
  for (let index = 0; index < ranges.length; index += 1) {
    const { start, end } = ranges[index];
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `invalid page range at index ${index + 1}`);
    }
    if (end > totalPages) {
      throw new OfficeError(
        OFFICE_ERROR.INVALID_ARGUMENT,
        `page range ${start}-${end} exceeds the source PDF page count (${totalPages})`,
      );
    }
    try {
      const freshSource = await loadPdfLibDocument(data, {
        message: "source PDF is corrupt or could not be parsed",
      });
      const output = await PDFDocument.create({ updateMetadata: false });
      const pages = await output.copyPages(
        freshSource,
        Array.from({ length: end - start + 1 }, (_, offset) => start - 1 + offset),
      );
      for (const page of pages) output.addPage(page);
      results.push({
        buffer: Buffer.from(await output.save()),
        start,
        end,
        pageCount: end - start + 1,
      });
    } catch (error) {
      throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "PDF split failed" });
    }
  }
  return results;
}

/** Fill AcroForm fields in a copy of the source PDF. */
export async function fillPdfFormBuffer(data, fields, { flatten = false } = {}) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.keys(fields).length === 0) {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "fields must be a non-empty object");
  }
  const source = await loadPdfLibDocument(data, { message: "source PDF is corrupt or could not be parsed" });
  try {
    const form = source.getForm();
    const byName = new Map();
    for (const field of form.getFields()) {
      try {
        byName.set(field.getName(), field);
      } catch {
        // Ignore an unnamed field; it cannot be addressed by the request.
      }
    }
    let needsUnicodeFont = false;
    for (const [name, rawValue] of Object.entries(fields)) {
      const field = byName.get(name);
      if (!field) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `form field not found: ${name}`);
      try {
        if (field instanceof PDFTextField) {
          const text = rawValue === null || rawValue === undefined ? "" : String(rawValue);
          if ([...text].some((char) => char.codePointAt(0) > 0xff)) needsUnicodeFont = true;
          field.setText(text);
        } else if (field instanceof PDFCheckBox) {
          const truthy =
            rawValue === true ||
            ["true", "1", "yes", "on", "checked"].includes(String(rawValue).trim().toLowerCase());
          if (truthy) field.check();
          else field.uncheck();
        } else if (field instanceof PDFDropdown) {
          if (Array.isArray(rawValue)) field.select(rawValue.map((entry) => String(entry)));
          else field.select(String(rawValue));
        } else if (field instanceof PDFRadioGroup) {
          field.select(String(rawValue));
        } else if (field instanceof PDFOptionList) {
          if (Array.isArray(rawValue)) field.select(rawValue.map((entry) => String(entry)));
          else field.select(String(rawValue));
        } else {
          throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `unsupported form field type for: ${name}`);
        }
      } catch (error) {
        if (error instanceof OfficeError) throw error;
        throw new OfficeError(
          OFFICE_ERROR.INVALID_ARGUMENT,
          `could not fill form field ${name}: value or field type is unsupported`,
        );
      }
    }
    if (needsUnicodeFont) {
      source.registerFontkit(fontkit);
      const fontBytes = await readFile(bundledFontPath("NotoSansHans-Regular.otf"));
      const font = await source.embedFont(new Uint8Array(fontBytes), { subset: true });
      form.updateFieldAppearances(font);
    }
    if (flatten === true) form.flatten();
    const saved = needsUnicodeFont
      ? await source.save({ updateFieldAppearances: false })
      : await source.save();
    return Buffer.from(saved);
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "PDF form fill failed" });
  }
}
