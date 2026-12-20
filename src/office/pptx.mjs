/**
 * PPTX parsing, generation and text editing (AGT-151).
 *
 * Generation uses PptxGenJS (slides, title/body/bullets, tables, speaker notes,
 * basic theme/font settings). Parsing reads the OOXML package directly so slide
 * order follows presentation.xml relationships and speaker notes are included.
 */
import path from "node:path";
import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";
import { OFFICE_ERROR, OfficeError, mapOfficeError } from "./errors.mjs";
import { OFFICE_LIMITS } from "./formats.mjs";
import {
  attr,
  attrLocal,
  descendants,
  elementChildren,
  elementText,
  firstDescendant,
  localName,
  parseXml,
  serializeXml,
  TextBuilder,
} from "./xml.mjs";

function relationshipId(node) {
  const exact = attr(node, "r:id");
  if (exact) return exact;
  if (!node?.attributes) return null;
  for (let index = 0; index < node.attributes.length; index += 1) {
    const attribute = node.attributes[index];
    if (localName(attribute) === "id" && (attribute.prefix === "r" || /relationships/i.test(attribute.namespaceURI ?? ""))) {
      return attribute.value;
    }
  }
  return null;
}

function resolvePackageTarget(baseDir, target) {
  if (typeof target !== "string" || target.length === 0) return null;
  const cleaned = target.replace(/\\/g, "/");
  if (cleaned.startsWith("/")) return path.posix.normalize(cleaned.slice(1));
  return path.posix.normalize(path.posix.join(baseDir, cleaned));
}

async function readXmlPart(zip, partPath) {
  const file = zip.file(partPath);
  if (!file) return null;
  return await file.async("string");
}

async function loadRelationships(zip, relsPath) {
  const xml = await readXmlPart(zip, relsPath);
  if (!xml) return new Map();
  const document = parseXml(xml, { label: relsPath });
  const map = new Map();
  for (const relationship of descendants(document.documentElement, "Relationship")) {
    const id = attr(relationship, "Id");
    const target = attr(relationship, "Target");
    const type = attr(relationship, "Type") ?? "";
    if (id && target) map.set(id, { target, type });
  }
  return map;
}

export async function loadSlidePaths(zip) {
  const presentationXml = await readXmlPart(zip, "ppt/presentation.xml");
  if (!presentationXml) {
    throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "PPTX file is missing ppt/presentation.xml");
  }
  const presentation = parseXml(presentationXml, { label: "ppt/presentation.xml" });
  const rels = await loadRelationships(zip, "ppt/_rels/presentation.xml.rels");
  const slideList = firstDescendant(presentation.documentElement, "sldIdLst");
  const slides = [];
  if (slideList) {
    for (const slideId of elementChildren(slideList)) {
      if (localName(slideId) !== "sldId") continue;
      const relId = relationshipId(slideId);
      const relationship = relId ? rels.get(relId) : null;
      const slidePath = relationship ? resolvePackageTarget("ppt", relationship.target) : null;
      if (slidePath && zip.file(slidePath)) slides.push(slidePath);
    }
  }
  if (slides.length > 0) return slides;
  // Fallback for hand-built packages without a usable relationship list.
  return Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const aNumber = Number(/(\d+)\.xml$/i.exec(a)?.[1] ?? 0);
      const bNumber = Number(/(\d+)\.xml$/i.exec(b)?.[1] ?? 0);
      return aNumber - bNumber;
    });
}

function paragraphText(paragraph) {
  const parts = [];
  const stack = [paragraph];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.nodeType === 3 || current.nodeType === 4) {
      parts.push(current.data ?? current.nodeValue ?? "");
      continue;
    }
    if (current.nodeType !== 1) continue;
    const name = localName(current);
    if (name === "br") {
      parts.push("\n");
      continue;
    }
    if (name === "t") {
      parts.push(elementText(current));
      continue;
    }
    const children = current.childNodes;
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return parts.join("").replace(/[ \t]+\n/g, "\n").trim();
}

function tableRowsFromXml(table) {
  const rows = [];
  const rowNodes = elementChildren(table).filter((child) => localName(child) === "tr");
  for (const rowNode of rowNodes) {
    const cells = [];
    for (const cellNode of elementChildren(rowNode)) {
      if (localName(cellNode) !== "tc") continue;
      const paragraphs = descendants(cellNode, "p")
        .map((paragraph) => paragraphText(paragraph))
        .filter(Boolean);
      cells.push(paragraphs.join(" ").trim());
      if (cells.length >= OFFICE_LIMITS.maxTableColumns) break;
    }
    if (cells.length > 0) rows.push(cells);
    if (rows.length >= OFFICE_LIMITS.maxTableRows) break;
  }
  return rows;
}

function renderTable(rows, builder) {
  if (rows.length === 0) return;
  const columns = Math.max(...rows.map((row) => row.length));
  rows.forEach((row, rowIndex) => {
    const padded = [...row];
    while (padded.length < columns) padded.push("");
    builder.line(
      `| ${padded.map((cell) => String(cell).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim()).join(" | ")} |`,
    );
    if (rowIndex === 0) builder.line(`| ${Array.from({ length: columns }, () => "---").join(" | ")} |`);
  });
}

function extractSlideContent(xmlText, builder, label) {
  const document = parseXml(xmlText, { label });
  const root = document.documentElement;
  const lines = [];
  const tables = [];
  let foundContent = false;

  function extractShapeText(txBody) {
    const paragraphs = elementChildren(txBody).filter((child) => localName(child) === "p");
    const values = [];
    for (const paragraph of paragraphs) {
      const text = paragraphText(paragraph);
      if (text) values.push(text);
    }
    if (paragraphs.length === 0) {
      const fallback = paragraphText(txBody);
      if (fallback) values.push(fallback);
    }
    return values;
  }

  function walk(node) {
    for (const child of elementChildren(node)) {
      const name = localName(child);
      if (name === "tbl") {
        const rows = tableRowsFromXml(child);
        if (rows.length > 0) {
          tables.push(rows);
          foundContent = true;
        }
        continue;
      }
      if (name === "txBody") {
        const values = extractShapeText(child);
        for (const value of values) {
          lines.push(value);
          foundContent = true;
        }
        continue;
      }
      if (name === "p") {
        const text = paragraphText(child);
        if (text) {
          lines.push(text);
          foundContent = true;
        }
        continue;
      }
      walk(child);
    }
  }
  walk(root);

  for (const line of lines) {
    for (const part of line.split("\n")) {
      if (part.trim() !== "") builder.line(part);
    }
  }
  for (const rows of tables) renderTable(rows, builder);
  if (!foundContent) builder.line("(no text on slide / 此页无文字)");
}

async function extractNotesText(zip, slidePath) {
  const slideName = path.posix.basename(slidePath);
  const relsPath = path.posix.join(path.posix.dirname(slidePath), "_rels", `${slideName}.rels`);
  const rels = await loadRelationships(zip, relsPath);
  let notesPath = null;
  for (const relationship of rels.values()) {
    if (/\/notesSlide$/i.test(relationship.type)) {
      notesPath = resolvePackageTarget(path.posix.dirname(slidePath), relationship.target);
      if (notesPath && zip.file(notesPath)) break;
      notesPath = null;
    }
  }
  if (!notesPath) return null;
  const xml = await readXmlPart(zip, notesPath);
  if (!xml) return null;
  const document = parseXml(xml, { label: notesPath });
  const texts = [];
  for (const txBody of descendants(document.documentElement, "txBody")) {
    // Skip slide-number/footer/header placeholders; only the notes body is user content.
    let ancestor = txBody.parentNode;
    let placeholderType = null;
    while (ancestor && ancestor.nodeType === 1) {
      if (localName(ancestor) === "sp" || localName(ancestor) === "graphicFrame") break;
      ancestor = ancestor.parentNode;
    }
    if (ancestor) {
      const placeholder = firstDescendant(ancestor, "ph");
      if (placeholder) placeholderType = attr(placeholder, "type");
    }
    if (placeholderType && !["body", "obj", "tbl"].includes(placeholderType)) continue;
    for (const paragraph of elementChildren(txBody).filter((child) => localName(child) === "p")) {
      const text = paragraphText(paragraph);
      if (text) texts.push(text);
    }
  }
  const joined = texts.join(" ").trim();
  return joined || null;
}

/** Extract slide-ordered text, tables and speaker notes from PPTX. */
export async function extractPptx(data) {
  if (!Buffer.isBuffer(data) || data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) {
    throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "PPTX file is not a valid ZIP package");
  }
  let zip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "PPTX file is corrupt or not a ZIP package" });
  }
  try {
    const slidePaths = await loadSlidePaths(zip);
    const builder = new TextBuilder();
    if (slidePaths.length === 0) {
      builder.line("[presentation has no slides / 无幻灯片]");
      return builder.toString();
    }
    for (let index = 0; index < slidePaths.length; index += 1) {
      if (index >= OFFICE_LIMITS.maxSlides) {
        builder.line(`[truncated: more than ${OFFICE_LIMITS.maxSlides} slides]`);
        break;
      }
      if (builder.truncated) break;
      const slidePath = slidePaths[index];
      const xml = await readXmlPart(zip, slidePath);
      if (!xml) continue;
      builder.line(`## Slide ${index + 1} / 第 ${index + 1} 页`);
      extractSlideContent(xml, builder, slidePath);
      const notes = await extractNotesText(zip, slidePath);
      if (notes) builder.line(`Speaker notes / 演讲者备注: ${notes.replace(/\s+/g, " ").trim()}`);
      builder.line("");
    }
    return builder.toString();
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "PPTX presentation could not be parsed" });
  }
}

function safeColor(value, fallback) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toUpperCase() : fallback;
}

function validatePptxSlides(slides) {
  if (slides === undefined || slides === null) return [];
  if (!Array.isArray(slides)) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "slides must be an array");
  if (slides.length > OFFICE_LIMITS.maxSlides) {
    throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `presentation has too many slides (max ${OFFICE_LIMITS.maxSlides})`);
  }
  return slides.map((slide, index) => {
    if (!slide || typeof slide !== "object") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `slide ${index + 1} must be an object`);
    }
    let table = null;
    if (slide.table !== undefined && slide.table !== null) {
      if (typeof slide.table !== "object" || !Array.isArray(slide.table.rows) || slide.table.rows.length === 0) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `slide ${index + 1} table requires non-empty rows`);
      }
      if (slide.table.rows.length > OFFICE_LIMITS.maxTableRows) {
        throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `slide ${index + 1} table has too many rows`);
      }
      const rows = slide.table.rows.map((row) => {
        if (!Array.isArray(row) || row.length === 0) {
          throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `slide ${index + 1} table row must be non-empty`);
        }
        if (row.length > OFFICE_LIMITS.maxTableColumns) {
          throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `slide ${index + 1} table has too many columns`);
        }
        return row.map((cell) => String(cell ?? ""));
      });
      table = { rows, header: slide.table.header !== false };
    }
    const bullets = slide.bullets === undefined ? [] : slide.bullets;
    if (!Array.isArray(bullets) || bullets.some((entry) => typeof entry !== "string")) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `slide ${index + 1} bullets must be an array of strings`);
    }
    if (bullets.length > 200) throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `slide ${index + 1} has too many bullets`);
    return {
      title: typeof slide.title === "string" ? slide.title : "",
      text: typeof slide.text === "string" ? slide.text : "",
      bullets,
      table,
      notes: typeof slide.notes === "string" ? slide.notes : "",
    };
  });
}

/** Generate a PPTX presentation with multiple slides, tables and notes. */
export async function createPptxBuffer(input = {}) {
  try {
    const parsedSlides = validatePptxSlides(input.slides);
    const title = typeof input.title === "string" ? input.title : "";
    const themeInput = input.theme && typeof input.theme === "object" ? input.theme : {};
    const primary = safeColor(themeInput.primaryColor, "2F5597");
    const bodyColor = safeColor(themeInput.bodyColor, "333333");
    const background = safeColor(themeInput.background, "FFFFFF");
    const fontFace =
      typeof themeInput.fontFace === "string" && themeInput.fontFace.trim()
        ? themeInput.fontFace.trim().slice(0, 100)
        : "Microsoft YaHei";
    const titleSize = Number.isFinite(themeInput.titleSize)
      ? Math.min(72, Math.max(12, Number(themeInput.titleSize)))
      : 28;
    const bodySize = Number.isFinite(themeInput.bodySize)
      ? Math.min(48, Math.max(9, Number(themeInput.bodySize)))
      : 16;
    const totalChars =
      title.length +
      parsedSlides.reduce(
        (sum, slide) => sum + slide.title.length + slide.text.length + slide.bullets.join("").length + slide.notes.length,
        0,
      );
    if (totalChars > OFFICE_LIMITS.maxInputTextChars) {
      throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "presentation input exceeds the text limit");
    }

    const pptx = new PptxGenJS();
    pptx.layout = "LAYOUT_WIDE";
    if (title) pptx.title = title;
    pptx.company = "Cloud Pi";
    pptx.theme = { headFontFace: fontFace, bodyFontFace: fontFace, lang: "zh-CN" };
    const slides = parsedSlides.length > 0 ? parsedSlides : [{ title, text: "", bullets: [], table: null, notes: "" }];
    for (const slideInput of slides) {
      const slide = pptx.addSlide();
      slide.background = { color: background };
      let y = 0.45;
      if (slideInput.title) {
        slide.addText(slideInput.title, {
          x: 0.7,
          y,
          w: 11.9,
          h: 0.8,
          fontSize: titleSize,
          bold: true,
          color: primary,
          fontFace,
          margin: 0,
        });
        y += 1.0;
      }
      if (slideInput.text) {
        slide.addText(slideInput.text, {
          x: 0.7,
          y,
          w: 11.9,
          h: 1.3,
          fontSize: bodySize,
          color: bodyColor,
          fontFace,
          valign: "top",
          margin: 0,
        });
        y += 1.5;
      }
      if (slideInput.bullets.length > 0) {
        slide.addText(
          slideInput.bullets.map((text) => ({ text, options: { bullet: true } })),
          {
            x: 0.7,
            y,
            w: 11.9,
            h: 1.5,
            fontSize: bodySize,
            color: bodyColor,
            fontFace,
            valign: "top",
            margin: 0,
          },
        );
        y += 1.7;
      }
      if (slideInput.table) {
        const rows = slideInput.table.rows.map((row, rowIndex) =>
          row.map((cell) => ({
            text: cell,
            options: {
              bold: slideInput.table.header && rowIndex === 0,
              fill: slideInput.table.header && rowIndex === 0 ? { color: "E8EEF7" } : undefined,
            },
          })),
        );
        slide.addTable(rows, {
          x: 0.7,
          y: Math.min(y, 4.9),
          w: 11.9,
          fontSize: bodySize,
          color: bodyColor,
          fontFace,
          border: { pt: 1, color: "BFBFBF" },
          autoPage: false,
        });
      }
      if (slideInput.notes) slide.addNotes(slideInput.notes);
    }
    const output = await pptx.write({ outputType: "nodebuffer" });
    return Buffer.isBuffer(output) ? output : Buffer.from(output);
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "PPTX generation failed" });
  }
}

/** Replace text in one or more slides of a copy of an existing PPTX. */
export async function editPptxBuffer(sourceBuffer, operations = []) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "operations must be a non-empty array");
  }
  if (operations.length > OFFICE_LIMITS.maxOperations) {
    throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "too many edit operations");
  }
  let zip;
  try {
    zip = await JSZip.loadAsync(sourceBuffer);
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "source PPTX is corrupt or not a ZIP package" });
  }
  let slidePaths;
  try {
    slidePaths = await loadSlidePaths(zip);
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "source PPTX presentation is invalid" });
  }
  if (slidePaths.length === 0) throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "source PPTX has no slides");
  const documents = new Map();
  const dirty = new Set();

  async function documentFor(slidePath) {
    if (documents.has(slidePath)) return documents.get(slidePath);
    const xml = await zip.file(slidePath)?.async("string");
    if (!xml) throw new OfficeError(OFFICE_ERROR.CORRUPT, `slide part is missing: ${path.posix.basename(slidePath)}`);
    const document = parseXml(xml, { label: path.posix.basename(slidePath) });
    documents.set(slidePath, document);
    return document;
  }

  for (const operation of operations) {
    if (!operation || typeof operation !== "object") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "each operation must be an object");
    }
    const type = operation.type === undefined ? "replace_text" : operation.type;
    if (type !== "replace_text") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `unsupported PPTX edit operation: ${type}`);
    }
    if (typeof operation.find !== "string" || operation.find.length === 0) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "replace_text requires a non-empty find string");
    }
    const replacement = typeof operation.replace === "string" ? operation.replace : "";
    const replaceAll = operation.all !== false;
    let targets;
    if (operation.slide !== undefined && operation.slide !== null) {
      if (!Number.isInteger(operation.slide) || operation.slide < 1 || operation.slide > slidePaths.length) {
        throw new OfficeError(
          OFFICE_ERROR.INVALID_ARGUMENT,
          `slide must be an integer between 1 and ${slidePaths.length}`,
        );
      }
      targets = [slidePaths[operation.slide - 1]];
    } else {
      targets = slidePaths;
    }
    let replacements = 0;
    for (const slidePath of targets) {
      const document = await documentFor(slidePath);
      for (const node of descendants(document.documentElement, "t", { limit: 100_000 })) {
        const text = elementText(node);
        if (!text.includes(operation.find)) continue;
        if (replaceAll) {
          replacements += text.split(operation.find).length - 1;
          node.textContent = text.split(operation.find).join(replacement);
        } else {
          const index = text.indexOf(operation.find);
          node.textContent = text.slice(0, index) + replacement + text.slice(index + operation.find.length);
          replacements += 1;
          break;
        }
      }
      if (replacements > 0) dirty.add(slidePath);
      if (!replaceAll && replacements > 0) break;
    }
    if (replacements === 0) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "replace_text target was not found in the selected slide(s)");
    }
  }

  try {
    for (const slidePath of dirty) {
      zip.file(slidePath, serializeXml(documents.get(slidePath)));
    }
    return await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "PPTX edit failed" });
  }
}
