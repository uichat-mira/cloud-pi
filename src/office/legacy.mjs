/**
 * Legacy binary Office readers (AGT-153): `.doc` and `.ppt`.
 *
 * Both formats are OLE compound documents parsed inside the Node process with
 * no system Office binary. `.doc` uses the MIT-licensed `word-extractor`
 * package; `.ppt` reads the `PowerPoint Document` record stream with `cfb`
 * and extracts `TextCharsAtom` / `TextBytesAtom` records best-effort. Output
 * is plain text only: layout, images, charts, animations and full table
 * reconstruction are not restored.
 */
import CFB from "cfb";
import WordExtractor from "word-extractor";
import { OFFICE_ERROR, OfficeError, mapOfficeError } from "./errors.mjs";
import { OFFICE_FORMAT, OFFICE_LIMITS, validateOfficeDocument } from "./formats.mjs";
import { TextBuilder } from "./xml.mjs";

const PPT_RECORD = Object.freeze({
  SLIDE: 1006,
  SLIDE_PERSIST_ATOM: 1011,
  TEXT_HEADER_ATOM: 3999,
  TEXT_CHARS_ATOM: 4000,
  TEXT_BYTES_ATOM: 4001,
  SLIDE_LIST_WITH_TEXT: 4080,
});

const PPT_MAX_DEPTH = 32;
const PPT_MAX_RECORDS = 100_000;

function decodeWindows1252(buffer) {
  try {
    return new TextDecoder("windows-1252").decode(buffer);
  } catch {
    return buffer.toString("latin1");
  }
}

function normalizeExtractedText(value) {
  const normalized = String(value ?? "")
    .replaceAll("\u0000", "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("\u000b", "\n")
    .replaceAll("\u000c", "\n");
  const lines = [];
  let previousBlank = false;
  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trimEnd();
    if (line.length === 0) {
      if (!previousBlank) lines.push("");
      previousBlank = true;
      continue;
    }
    lines.push(line);
    previousBlank = false;
  }
  return lines.join("\n").trim();
}

function boundedText(value, { truncatedLabel } = {}) {
  const builder = new TextBuilder({
    maxChars: OFFICE_LIMITS.maxExtractChars,
    truncatedLabel: truncatedLabel ?? "[truncated: legacy document content exceeds extraction limit]",
  });
  builder.add(value);
  return builder.toString();
}

/**
 * Extract paragraph and table-cell text from a legacy Word `.doc` file.
 * Body text keeps paragraph breaks; Word's cell/row separators become tabs or
 * newlines via the extractor's text cleanup. Complex tables/fields are
 * best-effort.
 */
export async function extractDoc(data) {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "legacy .doc document is empty");
  }
  await validateOfficeDocument(OFFICE_FORMAT.DOC, data);
  let body;
  try {
    const extractor = new WordExtractor();
    const document = await extractor.extract(data);
    body = document.getBody({ filterUnicode: false });
  } catch (error) {
    const mapped = mapOfficeError(error, {
      code: OFFICE_ERROR.CORRUPT,
      message: "legacy .doc document is corrupt or could not be parsed",
    });
    if (mapped.code === OFFICE_ERROR.ENCRYPTED) {
      throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "legacy .doc document is encrypted or password-protected");
    }
    throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .doc document is corrupt or could not be parsed");
  }
  const text = normalizeExtractedText(body);
  if (text.length === 0) {
    return "[empty legacy .doc document or no extractable text / 旧版 .doc 无可用正文文本]\n";
  }
  return `${boundedText(text, { truncatedLabel: "[truncated: legacy .doc content exceeds extraction limit]" })}\n`;
}

function readPptRecordHeader(buffer, offset, end) {
  if (offset + 8 > end) return null;
  const flags = buffer.readUInt16LE(offset);
  return {
    ver: flags & 0x000f,
    instance: (flags >> 4) & 0x0fff,
    type: buffer.readUInt16LE(offset + 2),
    length: buffer.readUInt32LE(offset + 4),
    headerOffset: offset,
    bodyOffset: offset + 8,
  };
}

function decodePptTextAtom(buffer, start, end, type) {
  const payload = buffer.subarray(start, end);
  let text;
  if (type === PPT_RECORD.TEXT_CHARS_ATOM) {
    text = payload.toString("utf16le");
  } else {
    text = decodeWindows1252(payload);
  }
  return normalizeExtractedText(text);
}

function appendPptTextLines(lines, text) {
  if (!text) return;
  for (const part of text.split(/\n+/)) {
    const line = part.trimEnd();
    if (line.trim().length > 0) lines.push(line);
  }
}

/**
 * Parse a `PowerPoint Document` stream into slides with extracted text lines.
 * Exported for focused unit tests.
 */
export function parsePptStream(stream) {
  if (!Buffer.isBuffer(stream) || stream.length < 8) {
    throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .ppt presentation is corrupt or truncated");
  }
  const state = {
    records: 0,
    slideLists: [],
    slideContainers: [],
    fallbackLines: [],
  };

  function walk(start, end, depth, sink) {
    let offset = start;
    while (offset + 8 <= end) {
      const header = readPptRecordHeader(stream, offset, end);
      if (!header) break;
      const bodyEnd = header.bodyOffset + header.length;
      if (bodyEnd > end) {
        throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .ppt presentation is corrupt or truncated");
      }
      state.records += 1;
      if (state.records > PPT_MAX_RECORDS) {
        throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "legacy .ppt presentation contains too many records");
      }
      if (header.type === PPT_RECORD.TEXT_CHARS_ATOM || header.type === PPT_RECORD.TEXT_BYTES_ATOM) {
        const text = decodePptTextAtom(stream, header.bodyOffset, bodyEnd, header.type);
        appendPptTextLines(sink, text);
      } else if (header.type === PPT_RECORD.SLIDE_LIST_WITH_TEXT && header.instance === 1) {
        const slides = [];
        let current = null;
        collectSlideList(header.bodyOffset, bodyEnd, depth + 1, slides, () => current, (value) => {
          current = value;
        });
        state.slideLists.push(slides);
      } else if (header.type === PPT_RECORD.SLIDE) {
        const lines = [];
        walk(header.bodyOffset, bodyEnd, depth + 1, lines);
        state.slideContainers.push({ lines });
      } else if (header.ver === 0xf) {
        if (depth >= PPT_MAX_DEPTH) {
          throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .ppt presentation is nested too deeply");
        }
        walk(header.bodyOffset, bodyEnd, depth + 1, sink);
      }
      offset = bodyEnd;
    }
    return offset;
  }

  function collectSlideList(start, end, depth, slides, getCurrent, setCurrent) {
    let offset = start;
    while (offset + 8 <= end) {
      const header = readPptRecordHeader(stream, offset, end);
      if (!header) break;
      const bodyEnd = header.bodyOffset + header.length;
      if (bodyEnd > end) {
        throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .ppt presentation is corrupt or truncated");
      }
      state.records += 1;
      if (state.records > PPT_MAX_RECORDS) {
        throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "legacy .ppt presentation contains too many records");
      }
      if (header.type === PPT_RECORD.SLIDE_PERSIST_ATOM) {
        const slide = { lines: [] };
        slides.push(slide);
        setCurrent(slide);
      } else if (header.type === PPT_RECORD.TEXT_CHARS_ATOM || header.type === PPT_RECORD.TEXT_BYTES_ATOM) {
        let slide = getCurrent();
        if (!slide) {
          slide = { lines: [] };
          slides.push(slide);
          setCurrent(slide);
        }
        appendPptTextLines(slide.lines, decodePptTextAtom(stream, header.bodyOffset, bodyEnd, header.type));
      } else if (header.ver === 0xf && depth < PPT_MAX_DEPTH) {
        walk(header.bodyOffset, bodyEnd, depth + 1, getCurrent()?.lines ?? state.fallbackLines);
      }
      offset = bodyEnd;
    }
  }

  walk(0, stream.length, 0, state.fallbackLines);

  const withText = (slides) => slides.filter((slide) => slide.lines.length > 0);
  const slideListSlides = state.slideLists.flat();
  let slides;
  if (withText(slideListSlides).length > 0) {
    slides = slideListSlides;
  } else if (withText(state.slideContainers).length > 0) {
    slides = state.slideContainers;
  } else if (withText(slideListSlides).length === 0 && slideListSlides.length > 0) {
    slides = slideListSlides;
  } else if (state.slideContainers.length > 0) {
    slides = state.slideContainers;
  } else {
    slides = [{ lines: state.fallbackLines }];
  }
  return slides;
}

/**
 * Best-effort text extraction from a legacy PowerPoint `.ppt` presentation.
 * When slide boundaries are found each slide is emitted with a page/slide
 * marker; images, layout, charts, animations and speaker notes are not
 * restored.
 */
export async function extractPpt(data) {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "legacy .ppt presentation is empty");
  }
  await validateOfficeDocument(OFFICE_FORMAT.PPT, data);
  let stream;
  try {
    const cfb = CFB.read(data, { type: "buffer" });
    const entry = CFB.find(cfb, "/PowerPoint Document");
    if (!entry || !entry.content) {
      throw new OfficeError(
        OFFICE_ERROR.INVALID_FILE,
        "legacy .ppt presentation is missing the PowerPoint Document stream",
      );
    }
    stream = Buffer.from(entry.content);
  } catch (error) {
    if (error instanceof OfficeError) throw error;
    throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .ppt presentation is corrupt or could not be parsed");
  }

  let slides;
  try {
    slides = parsePptStream(stream);
  } catch (error) {
    if (error instanceof OfficeError) throw error;
    throw mapOfficeError(error, {
      code: OFFICE_ERROR.CORRUPT,
      message: "legacy .ppt presentation could not be parsed",
    });
  }

  const builder = new TextBuilder({
    maxChars: OFFICE_LIMITS.maxExtractChars,
    truncatedLabel: "[truncated: legacy .ppt content exceeds extraction limit]",
  });
  const renderedSlides = slides.slice(0, OFFICE_LIMITS.maxSlides);
  if (slides.length > OFFICE_LIMITS.maxSlides) {
    builder.line(`[truncated: presentation has more than ${OFFICE_LIMITS.maxSlides} slides]`);
  }
  for (let index = 0; index < renderedSlides.length; index += 1) {
    if (builder.truncated) break;
    const slide = renderedSlides[index];
    builder.line(`## Slide ${index + 1} / 第 ${index + 1} 页`);
    if (slide.lines.length === 0) {
      builder.line("[no text detected on this slide / 此页未提取到文本]");
    } else {
      for (const line of slide.lines) {
        builder.line(line);
      }
    }
    builder.line("");
  }
  builder.line(
    "[Legacy .ppt best-effort text extraction only: layout, images, charts, animations, notes and complete table structure are not restored / 旧版 .ppt 仅为尽力提取纯文本，不还原版式、图片、图表、动画、备注或完整表格结构]",
  );
  return builder.toString();
}
