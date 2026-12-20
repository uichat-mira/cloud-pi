/**
 * DOCX parsing, generation and editing (AGT-151).
 *
 * Reading uses the OOXML package directly (JSZip + DOM): paragraphs, headings,
 * list markers, tables, comments (author + body) and tracked changes
 * (w:ins / w:del) are all surfaced explicitly. Generation uses `docx`; editing
 * mutates a copy of the package and never touches the source attachment.
 */
import { randomBytes } from "node:crypto";
import JSZip from "jszip";
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  Table,
  TableRow,
  TableCell,
  CommentRangeStart,
  CommentRangeEnd,
  CommentReference,
  InsertedTextRun,
  DeletedTextRun,
} from "docx";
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

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";

function skipInlineNode(name) {
  return (
    name === "pPr" ||
    name === "rPr" ||
    name === "sectPr" ||
    name === "proofErr" ||
    name === "bookmarkStart" ||
    name === "bookmarkEnd" ||
    name === "commentRangeStart" ||
    name === "commentRangeEnd" ||
    name === "commentReference"
  );
}

function plainTextOf(node, { includeDeleted = false } = {}) {
  let output = "";
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.nodeType === 3 || current.nodeType === 4) {
      output += current.data ?? current.nodeValue ?? "";
      continue;
    }
    if (current.nodeType !== 1) continue;
    const name = localName(current);
    if (name === "pPr" || name === "rPr") continue;
    if (name === "delText" && !includeDeleted) continue;
    if (name === "tab") {
      output += "\t";
      continue;
    }
    if (name === "br" || name === "cr") {
      output += "\n";
      continue;
    }
    if (name === "t" || name === "delText") {
      output += elementText(current);
      continue;
    }
    const children = current.childNodes;
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index]);
  }
  return output;
}

function collectParagraphText(paragraph) {
  const parts = [];
  function walk(node) {
    for (const child of elementChildren(node)) {
      const name = localName(child);
      if (skipInlineNode(name)) continue;
      if (name === "ins" || name === "moveTo") {
        const text = plainTextOf(child, { includeDeleted: false });
        if (text) parts.push(`[inserted/插入: ${text}]`);
        continue;
      }
      if (name === "del" || name === "moveFrom") {
        const text = plainTextOf(child, { includeDeleted: true });
        if (text) parts.push(`[deleted/删除: ${text}]`);
        continue;
      }
      if (name === "r") {
        for (const runChild of elementChildren(child)) {
          const runName = localName(runChild);
          if (runName === "rPr") continue;
          if (runName === "t" || runName === "delText") {
            parts.push(elementText(runChild));
          } else if (runName === "tab") {
            parts.push("\t");
          } else if (runName === "br" || runName === "cr") {
            parts.push("\n");
          }
        }
        continue;
      }
      if (name === "t") {
        parts.push(elementText(child));
        continue;
      }
      if (name === "tab") {
        parts.push("\t");
        continue;
      }
      if (name === "br" || name === "cr") {
        parts.push("\n");
        continue;
      }
      walk(child);
    }
  }
  walk(paragraph);
  return parts.join("");
}

function paragraphStyle(paragraph) {
  const pPr = elementChildren(paragraph).find((child) => localName(child) === "pPr");
  if (!pPr) return { style: null, isList: false, level: 1 };
  let style = null;
  let isList = false;
  let level = 1;
  for (const child of elementChildren(pPr)) {
    const name = localName(child);
    if (name === "pStyle") style = attrLocal(child, "val") ?? attr(child, "val");
    if (name === "numPr") isList = true;
  }
  if (style) {
    const match = /^(?:Heading|标题)\s*([1-6])$/i.exec(style.trim());
    if (match) level = Number(match[1]);
    else if (/^Heading$/i.test(style.trim())) level = 1;
    else if (/Heading([1-6])/i.test(style)) level = Number(/Heading([1-6])/i.exec(style)[1]);
  }
  return { style, isList, level };
}

function extractCellText(cell) {
  const lines = [];
  const visit = (node) => {
    for (const child of elementChildren(node)) {
      const name = localName(child);
      if (name === "p") {
        const text = collectParagraphText(child).replace(/\s+/g, " ").trim();
        if (text) lines.push(text);
      } else if (name === "tbl") {
        lines.push(renderTableInline(child));
      } else if (name === "tcPr" || name === "trPr" || name === "tblPr" || name === "tblGrid") {
        continue;
      } else {
        visit(child);
      }
    }
  };
  visit(cell);
  return lines.join(" ").trim();
}

function tableRows(table) {
  const rows = [];
  for (const row of descendants(table, "tr", { limit: OFFICE_LIMITS.maxTableRows + 1 })) {
    const cells = [];
    for (const cell of elementChildren(row)) {
      if (localName(cell) !== "tc") continue;
      cells.push(extractCellText(cell));
      if (cells.length >= OFFICE_LIMITS.maxTableColumns) break;
    }
    if (cells.length > 0) rows.push(cells);
    if (rows.length >= OFFICE_LIMITS.maxTableRows) break;
  }
  return rows;
}

function renderTableInline(table) {
  return tableRows(table)
    .map((row) => row.join(" | "))
    .join(" / ");
}

function escapeTableCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function renderTable(table, builder, tableNumber, stats) {
  const rows = tableRows(table);
  if (rows.length === 0) return;
  stats.tables += 1;
  const columns = Math.max(...rows.map((row) => row.length));
  builder.line(`[Table ${tableNumber}]`);
  rows.forEach((row, rowIndex) => {
    const padded = [...row];
    while (padded.length < columns) padded.push("");
    builder.line(`| ${padded.map(escapeTableCell).join(" | ")} |`);
    if (rowIndex === 0) {
      builder.line(`| ${Array.from({ length: columns }, () => "---").join(" | ")} |`);
    }
  });
}

function walkBlocks(parent, builder, stats) {
  for (const child of elementChildren(parent)) {
    if (stats.paragraphs >= OFFICE_LIMITS.maxDocxParagraphs || builder.truncated) return;
    const name = localName(child);
    if (name === "p") {
      const { style, isList, level } = paragraphStyle(child);
      let text = collectParagraphText(child).replace(/[ \t]+\n/g, "\n").trim();
      if (!text) continue;
      stats.paragraphs += 1;
      let prefix = "";
      if (style && /^(Heading|标题)/i.test(style.trim())) {
        prefix = `${"#".repeat(Math.min(6, Math.max(1, level)))} `;
      } else if (level > 1 && style && /Heading/i.test(style)) {
        prefix = `${"#".repeat(level)} `;
      } else if (isList) {
        prefix = "- ";
      }
      if (prefix) text = text.replace(/\n/g, `\n${" ".repeat(prefix.length)}`);
      builder.line(`${prefix}${text}`);
    } else if (name === "tbl") {
      stats.tableCount += 1;
      renderTable(child, builder, stats.tableCount, stats);
    } else if (
      name === "sdt" ||
      name === "sdtContent" ||
      name === "customXml" ||
      name === "ins" ||
      name === "moveTo" ||
      name === "tbl" ||
      name === "body"
    ) {
      walkBlocks(child, builder, stats);
    }
  }
}

function extractComments(commentsXml, builder) {
  if (!commentsXml) return;
  const document = parseXml(commentsXml, { label: "word/comments.xml" });
  const root = document.documentElement;
  const comments = descendants(root, "comment").slice(0, 2_000);
  if (comments.length === 0) return;
  builder.line("## Comments / 批注");
  for (const comment of comments) {
    const author = attrLocal(comment, "author") ?? attr(comment, "author") ?? "unknown";
    const id = attrLocal(comment, "id") ?? attr(comment, "id") ?? "?";
    const date = attrLocal(comment, "date") ?? attr(comment, "date");
    const paragraphs = elementChildren(comment)
      .filter((child) => localName(child) === "p")
      .map((paragraph) => collectParagraphText(paragraph).trim())
      .filter(Boolean);
    const text = paragraphs.join(" / ") || elementText(comment).trim();
    builder.line(
      `- [comment/批注 id=${id} author=${author}${date ? ` date=${date}` : ""}]: ${text}`,
    );
  }
}

/**
 * Extract readable text from a DOCX buffer.
 * @param {Buffer} data
 * @returns {Promise<string>}
 */
export async function extractDocx(data) {
  if (!Buffer.isBuffer(data) || data.length < 4 || data[0] !== 0x50 || data[1] !== 0x4b) {
    throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "DOCX file is not a valid ZIP package");
  }
  let zip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "DOCX file is corrupt or not a ZIP package" });
  }
  try {
    const documentXml = await zip.file("word/document.xml")?.async("string");
    if (!documentXml) {
      throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "DOCX file is missing word/document.xml");
    }
    const document = parseXml(documentXml, { label: "word/document.xml" });
    let commentsXml = null;
    try {
      commentsXml = (await zip.file("word/comments.xml")?.async("string")) ?? null;
    } catch {
      commentsXml = null;
    }
    const builder = new TextBuilder();
    if (commentsXml) {
      try {
        extractComments(commentsXml, builder);
        if (builder.length > 0) builder.line("");
      } catch {
        // A malformed comments part must not hide the document body.
      }
    }
    const body = firstDescendant(document.documentElement, "body") ?? document.documentElement;
    const stats = { paragraphs: 0, tables: 0, tableCount: 0 };
    walkBlocks(body, builder, stats);
    if (stats.paragraphs === 0 && stats.tables === 0 && builder.length === 0) {
      builder.line("[empty DOCX document / 空文档]");
    }
    return builder.toString();
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "DOCX document could not be parsed" });
  }
}

function textRunOptions(block) {
  const options = { text: String(block.text ?? "") };
  if (block.bold === true) options.bold = true;
  if (block.italic === true) options.italic = true;
  if (Number.isFinite(block.fontSize) && block.fontSize > 0) {
    options.size = Math.min(144, Math.max(8, Math.round(Number(block.fontSize) * 2)));
  }
  if (typeof block.color === "string" && /^#?[0-9a-fA-F]{6}$/.test(block.color.trim())) {
    options.color = block.color.trim().replace(/^#/, "");
  }
  return options;
}

function validateComments(comments) {
  if (comments === undefined || comments === null) return [];
  if (!Array.isArray(comments)) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "comments must be an array");
  if (comments.length > 200) throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "too many comments (max 200)");
  return comments.map((comment, index) => {
    if (!comment || typeof comment !== "object" || typeof comment.text !== "string" || comment.text.trim() === "") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `comment ${index + 1} requires non-empty text`);
    }
    return {
      author: typeof comment.author === "string" && comment.author.trim() ? comment.author.trim() : "Cloud Pi",
      text: comment.text,
      anchor: typeof comment.anchor === "string" ? comment.anchor : "",
    };
  });
}

function validateRevisions(revisions) {
  if (revisions === undefined || revisions === null) return [];
  if (!Array.isArray(revisions)) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "revisions must be an array");
  if (revisions.length > 500) throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "too many revisions (max 500)");
  return revisions.map((revision, index) => {
    if (!revision || typeof revision !== "object") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `revision ${index + 1} is invalid`);
    }
    const type = revision.type === "delete" ? "delete" : revision.type === "insert" ? "insert" : null;
    if (!type) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `revision ${index + 1} type must be insert or delete`);
    }
    if (typeof revision.text !== "string" || revision.text.length === 0) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `revision ${index + 1} requires text`);
    }
    return {
      type,
      text: revision.text,
      author: typeof revision.author === "string" && revision.author.trim() ? revision.author.trim() : "Cloud Pi",
    };
  });
}

function validateTables(tables) {
  if (tables === undefined || tables === null) return [];
  if (!Array.isArray(tables)) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "tables must be an array");
  if (tables.length > 100) throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "too many tables (max 100)");
  return tables.map((table, tableIndex) => {
    if (!table || typeof table !== "object" || !Array.isArray(table.rows) || table.rows.length === 0) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `table ${tableIndex + 1} requires non-empty rows`);
    }
    if (table.rows.length > OFFICE_LIMITS.maxTableRows) {
      throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "table has too many rows");
    }
    const rows = table.rows.map((row, rowIndex) => {
      if (!Array.isArray(row) || row.length === 0) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `table ${tableIndex + 1} row ${rowIndex + 1} must be a non-empty array`);
      }
      if (row.length > OFFICE_LIMITS.maxTableColumns) {
        throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "table has too many columns");
      }
      return row.map((cell) => String(cell ?? ""));
    });
    const width = Math.max(...rows.map((row) => row.length));
    return {
      header: table.header !== false,
      rows: rows.map((row) => [...row, ...Array.from({ length: width - row.length }, () => "")]),
    };
  });
}

function validateBlocks(blocks) {
  if (blocks === undefined || blocks === null) return [];
  if (!Array.isArray(blocks)) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "blocks must be an array");
  if (blocks.length > 2_000) throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "too many blocks (max 2000)");
  return blocks.map((block, index) => {
    if (!block || typeof block !== "object") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `block ${index + 1} is invalid`);
    }
    const type = block.type === undefined ? "paragraph" : block.type;
    if (!["paragraph", "heading", "list"].includes(type)) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `block ${index + 1} has unsupported type`);
    }
    if (typeof block.text !== "string") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `block ${index + 1} requires text`);
    }
    const level = Number.isInteger(block.level) ? Math.min(6, Math.max(1, block.level)) : 1;
    return { ...block, type, level };
  });
}

function headingFor(level) {
  return [
    HeadingLevel.HEADING_1,
    HeadingLevel.HEADING_2,
    HeadingLevel.HEADING_3,
    HeadingLevel.HEADING_4,
    HeadingLevel.HEADING_5,
    HeadingLevel.HEADING_6,
  ][Math.min(5, Math.max(0, level - 1))];
}

/**
 * Generate a DOCX buffer. Comments and tracked insertions/deletions are
 * emitted with the real OOXML elements so the shared extractor reads them back.
 */
export async function createDocxBuffer(input = {}) {
  try {
    const title = typeof input.title === "string" ? input.title : "";
    const blocks = validateBlocks(input.blocks);
    const tables = validateTables(input.tables);
    const comments = validateComments(input.comments);
    const revisions = validateRevisions(input.revisions);
    const totalChars =
      title.length +
      blocks.reduce((sum, block) => sum + block.text.length, 0) +
      revisions.reduce((sum, revision) => sum + revision.text.length, 0);
    if (totalChars > OFFICE_LIMITS.maxInputTextChars) {
      throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "document input exceeds the text limit");
    }

    // Attach each comment to the first anchored block; unanchored comments get
    // their own referenced paragraph so comments.xml is always linked.
    const attached = new Map();
    const unmatched = [];
    for (let id = 0; id < comments.length; id += 1) {
      const comment = comments[id];
      if (comment.anchor) {
        const blockIndex = blocks.findIndex((block) => block.text.includes(comment.anchor));
        if (blockIndex !== -1) {
          const list = attached.get(blockIndex) ?? [];
          list.push({ id, ...comment });
          attached.set(blockIndex, list);
          continue;
        }
      }
      unmatched.push({ id, ...comment });
    }

    const children = [];
    if (title) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          children: [new TextRun({ text: title, bold: true })],
        }),
      );
    }

    blocks.forEach((block, blockIndex) => {
      const blockComments = attached.get(blockIndex) ?? [];
      let runChildren;
      if (blockComments.length === 0) {
        runChildren = [new TextRun(textRunOptions(block))];
      } else {
        runChildren = [];
        let remaining = block.text;
        for (const comment of blockComments) {
          const position = remaining.indexOf(comment.anchor);
          if (position === -1) {
            unmatched.push({ id: comment.id, ...comment });
            continue;
          }
          const before = remaining.slice(0, position);
          if (before) runChildren.push(new TextRun({ ...textRunOptions(block), text: before }));
          runChildren.push(new CommentRangeStart(comment.id));
          runChildren.push(new TextRun({ ...textRunOptions(block), text: comment.anchor }));
          runChildren.push(new CommentRangeEnd(comment.id));
          runChildren.push(new CommentReference(comment.id));
          remaining = remaining.slice(position + comment.anchor.length);
        }
        if (remaining) runChildren.push(new TextRun({ ...textRunOptions(block), text: remaining }));
      }
      if (block.type === "heading") {
        children.push(new Paragraph({ heading: headingFor(block.level), children: runChildren }));
      } else if (block.type === "list") {
        if (block.ordered === true) {
          const text = block.text;
          children.push(new Paragraph({ children: [new TextRun({ ...textRunOptions(block), text: `1. ${text}` })] }));
        } else {
          children.push(new Paragraph({ bullet: { level: 0 }, children: runChildren }));
        }
      } else {
        children.push(new Paragraph({ children: runChildren }));
      }
    });

    for (const comment of unmatched) {
      const anchorText = comment.anchor || comment.text;
      children.push(
        new Paragraph({
          children: [
            new CommentRangeStart(comment.id),
            new TextRun({ text: anchorText }),
            new CommentRangeEnd(comment.id),
            new CommentReference(comment.id),
          ],
        }),
      );
    }

    for (const table of tables) {
      children.push(
        new Table({
          rows: table.rows.map(
            (row, rowIndex) =>
              new TableRow({
                children: row.map(
                  (cell) =>
                    new TableCell({
                      children: [
                        new Paragraph({
                          children: [
                            new TextRun({
                              text: cell,
                              bold: table.header && rowIndex === 0,
                            }),
                          ],
                        }),
                      ],
                    }),
                ),
              }),
          ),
        }),
      );
    }

    let revisionId = 1;
    for (const revision of revisions) {
      const options = {
        id: revisionId,
        author: revision.author,
        date: new Date(),
        text: revision.text,
      };
      revisionId += 1;
      const run = revision.type === "insert" ? new InsertedTextRun(options) : new DeletedTextRun(options);
      children.push(new Paragraph({ children: [run] }));
    }

    if (children.length === 0) children.push(new Paragraph(""));
    const document = new Document({
      creator: "Cloud Pi",
      title: title || "Cloud Pi Document",
      description: "Generated by Cloud Pi",
      comments:
        comments.length > 0
          ? {
              children: comments.map((comment, id) => ({
                id,
                author: comment.author,
                initials: comment.author.slice(0, 2),
                date: new Date(),
                children: [new Paragraph(comment.text)],
              })),
            }
          : undefined,
      sections: [{ children }],
    });
    return Buffer.from(await Packer.toBuffer(document));
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "DOCX generation failed" });
  }
}

function makeRunElement(document, text, templateRun = null) {
  const run = document.createElementNS(W_NS, "w:r");
  if (templateRun) {
    const rPr = elementChildren(templateRun).find((child) => localName(child) === "rPr");
    if (rPr) run.appendChild(rPr.cloneNode(true));
  }
  if (text) {
    const textNode = document.createElementNS(W_NS, "w:t");
    textNode.setAttribute("xml:space", "preserve");
    textNode.appendChild(document.createTextNode(text));
    run.appendChild(textNode);
  }
  return run;
}

function makeCommentMarker(document, name, id) {
  const element = document.createElementNS(W_NS, name);
  element.setAttribute("w:id", String(id));
  return element;
}

function appendParagraph(document, body, text, style) {
  const paragraph = document.createElementNS(W_NS, "w:p");
  if (style === "heading" || style === "list") {
    const pPr = document.createElementNS(W_NS, "w:pPr");
    if (style === "heading") {
      const pStyle = document.createElementNS(W_NS, "w:pStyle");
      pStyle.setAttribute("w:val", "Heading1");
      pPr.appendChild(pStyle);
    } else {
      pPr.appendChild(document.createElementNS(W_NS, "w:numPr"));
    }
    paragraph.appendChild(pPr);
  }
  paragraph.appendChild(makeRunElement(document, text));
  const sectionProperties = elementChildren(body).find((child) => localName(child) === "sectPr");
  if (sectionProperties) body.insertBefore(paragraph, sectionProperties);
  else body.appendChild(paragraph);
}

function getOrCreateCommentsPart(document, parts) {
  if (parts.commentsXml) {
    const commentsDocument = parseXml(parts.commentsXml, { label: "word/comments.xml" });
    return { document: commentsDocument, root: commentsDocument.documentElement, created: false };
  }
  const commentsDocument = parseXml(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:comments xmlns:w="${W_NS}"/>`,
    { label: "word/comments.xml" },
  );
  return { document: commentsDocument, root: commentsDocument.documentElement, created: true };
}

function ensureCommentsRegistered(document, parts) {
  if (!parts.contentTypesXml) {
    parts.contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CONTENT_TYPES_NS}"/>`;
  }
  const contentTypes = parseXml(parts.contentTypesXml, { label: "[Content_Types].xml" });
  const contentRoot = contentTypes.documentElement;
  const overrideName = "/word/comments.xml";
  const existingOverride = elementChildren(contentRoot).find(
    (child) => localName(child) === "Override" && attrLocal(child, "PartName") === overrideName,
  );
  if (!existingOverride) {
    const override = contentTypes.createElementNS(CONTENT_TYPES_NS, "Override");
    override.setAttribute("PartName", overrideName);
    override.setAttribute(
      "ContentType",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
    );
    contentRoot.appendChild(override);
  }
  parts.contentTypesXml = serializeXml(contentTypes);

  if (!parts.relsXml) {
    parts.relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}"/>`;
  }
  const rels = parseXml(parts.relsXml, { label: "word/_rels/document.xml.rels" });
  const relsRoot = rels.documentElement;
  const commentRelationship = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";
  const existing = elementChildren(relsRoot).find(
    (child) => localName(child) === "Relationship" && attr(child, "Type") === commentRelationship,
  );
  if (!existing) {
    const ids = new Set(
      elementChildren(relsRoot)
        .map((child) => attr(child, "Id"))
        .filter((value) => typeof value === "string"),
    );
    let suffix = randomBytes(3).toString("hex");
    let id = `rIdComments${suffix}`;
    while (ids.has(id)) {
      suffix = randomBytes(3).toString("hex");
      id = `rIdComments${suffix}`;
    }
    const relationship = rels.createElementNS(REL_NS, "Relationship");
    relationship.setAttribute("Id", id);
    relationship.setAttribute("Type", commentRelationship);
    relationship.setAttribute("Target", "comments.xml");
    relsRoot.appendChild(relationship);
  }
  parts.relsXml = serializeXml(rels);
}

function addCommentToPart(document, commentsDocument, root, { text, author }) {
  let maxId = -1;
  for (const comment of descendants(root, "comment")) {
    const id = Number(attrLocal(comment, "id") ?? attr(comment, "id"));
    if (Number.isInteger(id) && id > maxId) maxId = id;
  }
  const id = maxId + 1;
  const comment = commentsDocument.createElementNS(W_NS, "w:comment");
  comment.setAttribute("w:id", String(id));
  comment.setAttribute("w:author", author);
  comment.setAttribute("w:date", new Date().toISOString());
  const paragraph = commentsDocument.createElementNS(W_NS, "w:p");
  const run = commentsDocument.createElementNS(W_NS, "w:r");
  const textNode = commentsDocument.createElementNS(W_NS, "w:t");
  textNode.setAttribute("xml:space", "preserve");
  textNode.appendChild(commentsDocument.createTextNode(text));
  run.appendChild(textNode);
  paragraph.appendChild(run);
  comment.appendChild(paragraph);
  root.appendChild(comment);
  return id;
}

/**
 * Edit a copy of an existing DOCX buffer and return the new DOCX bytes. The
 * input Buffer is never mutated.
 */
export async function editDocxBuffer(sourceBuffer, operations = []) {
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
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "source DOCX is corrupt or not a ZIP package" });
  }
  const documentXml = await zip.file("word/document.xml")?.async("string");
  if (!documentXml) throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "source DOCX is missing word/document.xml");
  const document = parseXml(documentXml, { label: "word/document.xml" });
  const body = firstDescendant(document.documentElement, "body") ?? document.documentElement;
  const parts = {
    commentsXml: (await zip.file("word/comments.xml")?.async("string")) ?? null,
    contentTypesXml: (await zip.file("[Content_Types].xml")?.async("string")) ?? null,
    relsXml: (await zip.file("word/_rels/document.xml.rels")?.async("string")) ?? null,
  };
  let commentsState = null;
  let commentsDirty = false;

  for (const operation of operations) {
    if (!operation || typeof operation !== "object" || typeof operation.type !== "string") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "each operation requires a type");
    }
    const type = operation.type;
    if (type === "append_paragraph") {
      if (typeof operation.text !== "string" || operation.text.length === 0) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "append_paragraph requires text");
      }
      appendParagraph(document, body, operation.text, operation.style);
      continue;
    }
    if (type === "replace_text") {
      if (typeof operation.find !== "string" || operation.find.length === 0) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "replace_text requires a non-empty find string");
      }
      const replacement = typeof operation.replace === "string" ? operation.replace : "";
      const replaceAll = operation.all !== false;
      let replacements = 0;
      for (const node of descendants(document.documentElement, "t", { limit: 100_000 })) {
        const original = elementText(node);
        if (!original.includes(operation.find)) continue;
        if (replaceAll) {
          const count = original.split(operation.find).length - 1;
          node.textContent = original.split(operation.find).join(replacement);
          replacements += count;
        } else {
          const index = original.indexOf(operation.find);
          node.textContent = original.slice(0, index) + replacement + original.slice(index + operation.find.length);
          replacements += 1;
          break;
        }
      }
      if (replacements === 0) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "replace_text target was not found in the document");
      }
      continue;
    }
    if (type === "set_table_cell") {
      const tableIndex = Number.isInteger(operation.table) ? operation.table : 1;
      const rowIndex = Number.isInteger(operation.row) ? operation.row : 1;
      const columnIndex = Number.isInteger(operation.col) ? operation.col : 1;
      if (tableIndex < 1 || rowIndex < 1 || columnIndex < 1) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "table, row and col are 1-based positive integers");
      }
      if (typeof operation.text !== "string") {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "set_table_cell requires text");
      }
      const tables = descendants(document.documentElement, "tbl");
      const table = tables[tableIndex - 1];
      if (!table) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `table ${tableIndex} was not found`);
      const rows = elementChildren(table).filter((child) => localName(child) === "tr");
      const row = rows[rowIndex - 1];
      if (!row) throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `row ${rowIndex} was not found in table ${tableIndex}`);
      const cells = elementChildren(row).filter((child) => localName(child) === "tc");
      const cell = cells[columnIndex - 1];
      if (!cell) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `column ${columnIndex} was not found in table ${tableIndex} row ${rowIndex}`);
      }
      const cellProperties = elementChildren(cell).find((child) => localName(child) === "tcPr");
      while (cell.firstChild) cell.removeChild(cell.firstChild);
      if (cellProperties) cell.appendChild(cellProperties);
      const paragraph = document.createElementNS(W_NS, "w:p");
      paragraph.appendChild(makeRunElement(document, operation.text));
      cell.appendChild(paragraph);
      continue;
    }
    if (type === "add_comment") {
      if (typeof operation.anchor !== "string" || operation.anchor.length === 0) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "add_comment requires a non-empty anchor");
      }
      if (typeof operation.text !== "string" || operation.text.length === 0) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "add_comment requires non-empty text");
      }
      if (!commentsState) commentsState = getOrCreateCommentsPart(document, parts);
      const commentId = addCommentToPart(document, commentsState.document, commentsState.root, {
        text: operation.text,
        author: typeof operation.author === "string" && operation.author.trim() ? operation.author.trim() : "Cloud Pi",
      });
      commentsDirty = true;
      const textNode = descendants(document.documentElement, "t").find((node) =>
        elementText(node).includes(operation.anchor),
      );
      if (!textNode) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "add_comment anchor text was not found in the document");
      }
      let run = textNode.parentNode;
      while (run && (run.nodeType !== 1 || localName(run) !== "r")) run = run.parentNode;
      if (!run || !run.parentNode) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "add_comment anchor is not inside a text run");
      }
      const fullText = descendants(run, "t").map((node) => elementText(node)).join("");
      const position = fullText.indexOf(operation.anchor);
      const before = position > 0 ? fullText.slice(0, position) : "";
      const after = position + operation.anchor.length < fullText.length
        ? fullText.slice(position + operation.anchor.length)
        : "";
      const parent = run.parentNode;
      if (before) parent.insertBefore(makeRunElement(document, before, run), run);
      parent.insertBefore(makeCommentMarker(document, "w:commentRangeStart", commentId), run);
      parent.insertBefore(makeRunElement(document, operation.anchor, run), run);
      parent.insertBefore(makeCommentMarker(document, "w:commentRangeEnd", commentId), run);
      const referenceRun = document.createElementNS(W_NS, "w:r");
      const reference = document.createElementNS(W_NS, "w:commentReference");
      reference.setAttribute("w:id", String(commentId));
      referenceRun.appendChild(reference);
      parent.insertBefore(referenceRun, run);
      if (after) parent.insertBefore(makeRunElement(document, after, run), run);
      parent.removeChild(run);
      continue;
    }
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `unsupported DOCX edit operation: ${type}`);
  }

  try {
    if (commentsDirty && commentsState) {
      parts.commentsXml = serializeXml(commentsState.document);
      ensureCommentsRegistered(document, parts);
    }
    zip.file("word/document.xml", serializeXml(document));
    if (parts.commentsXml) zip.file("word/comments.xml", parts.commentsXml);
    if (commentsDirty || parts.contentTypesXml) zip.file("[Content_Types].xml", parts.contentTypesXml);
    if (commentsDirty || parts.relsXml) zip.file("word/_rels/document.xml.rels", parts.relsXml);
    return await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "DOCX edit failed" });
  }
}
