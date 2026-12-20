/**
 * Format table, bounded limits and structural upload validation for office
 * documents (AGT-151).
 *
 * The server is authoritative: a declared MIME type, the filename extension
 * and the actual container bytes must agree before an office attachment is
 * persisted. Text/CSV helpers remain in `src/conversation/attachments.mjs`.
 */
import JSZip from "jszip";
import XLSX from "xlsx";
import CFB from "cfb";
import { DOMParser } from "@xmldom/xmldom";
import { PDFDocument } from "pdf-lib";
import { OFFICE_ERROR, OfficeError, mapOfficeError } from "./errors.mjs";

export const OFFICE_FORMAT = Object.freeze({
  DOC: "doc",
  DOCX: "docx",
  PDF: "pdf",
  PPT: "ppt",
  PPTX: "pptx",
  XLSX: "xlsx",
  XLSM: "xlsm",
  XLS: "xls",
});

export const OFFICE_FORMAT_INFO = Object.freeze({
  doc: {
    format: "doc",
    extension: "doc",
    mimeType: "application/msword",
    label: "Word DOC",
  },
  docx: {
    format: "docx",
    extension: "docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    label: "Word DOCX",
  },
  pdf: {
    format: "pdf",
    extension: "pdf",
    mimeType: "application/pdf",
    label: "PDF",
  },
  ppt: {
    format: "ppt",
    extension: "ppt",
    mimeType: "application/vnd.ms-powerpoint",
    label: "PowerPoint PPT",
  },
  pptx: {
    format: "pptx",
    extension: "pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    label: "PowerPoint PPTX",
  },
  xlsx: {
    format: "xlsx",
    extension: "xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    label: "Excel XLSX",
  },
  xlsm: {
    format: "xlsm",
    extension: "xlsm",
    mimeType: "application/vnd.ms-excel.sheet.macroEnabled.12",
    label: "Excel XLSM",
  },
  xls: {
    format: "xls",
    extension: "xls",
    mimeType: "application/vnd.ms-excel",
    label: "Excel XLS",
  },
});

const MIME_TO_FORMAT = new Map();
for (const info of Object.values(OFFICE_FORMAT_INFO)) {
  MIME_TO_FORMAT.set(info.mimeType.toLowerCase(), info.format);
}
// Excel writes/consumers have shipped both macro-enabled MIME strings; accept
// the contract spelling as an alias while returning the canonical one.
MIME_TO_FORMAT.set(
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.macroenabled.12",
  OFFICE_FORMAT.XLSM,
);

const EXTENSION_TO_FORMAT = new Map(
  Object.values(OFFICE_FORMAT_INFO).map((info) => [info.extension, info.format]),
);

export const OFFICE_LIMITS = Object.freeze({
  /** Generated documents use the same hard cap as uploads. */
  maxGeneratedFileBytes: 8 * 1024 * 1024,
  /** Per-conversation generated artifacts cap. */
  maxGeneratedFilesPerConversation: 20,
  /** Internal extraction cap before the conversation attachment budget applies. */
  maxExtractChars: 200_000,
  maxDocxParagraphs: 5_000,
  maxTableRows: 1_000,
  maxTableColumns: 100,
  maxSheets: 50,
  maxRowsPerSheet: 5_000,
  maxCellsPerSheet: 8_000,
  maxSlides: 300,
  maxPdfPages: 300,
  maxPdfFormFields: 1_000,
  /** Pages with fewer non-whitespace characters are treated as missing a text layer. */
  pdfTextLayerMinChars: 4,
  /** Bounded visual OCR rendering (AGT-153). */
  maxPdfOcrPagesPerPdf: 6,
  maxPdfOcrPagesPerMessage: 6,
  maxPdfOcrPageDimension: 1_600,
  maxPdfOcrPagePixels: 2_500_000,
  maxPdfOcrImageBytes: 2 * 1024 * 1024,
  maxPdfOcrImageTotalBytes: 8 * 1024 * 1024,
  pdfOcrRenderTimeoutMs: 15_000,
  maxInputTextChars: 200_000,
  maxOperations: 200,
});

export function normalizeMimeType(value) {
  return String(value ?? "").split(";")[0].trim().toLowerCase();
}

export function officeFormatFromMime(mimeType) {
  const normalized = normalizeMimeType(mimeType);
  return normalized ? MIME_TO_FORMAT.get(normalized) ?? null : null;
}

export function officeFormatFromFilename(filename) {
  if (typeof filename !== "string") return null;
  const dot = filename.lastIndexOf(".");
  if (dot === -1) return null;
  return EXTENSION_TO_FORMAT.get(filename.slice(dot + 1).toLowerCase()) ?? null;
}

export function extensionForFormat(format) {
  return OFFICE_FORMAT_INFO[format]?.extension ?? null;
}

export function mimeTypeForFormat(format) {
  return OFFICE_FORMAT_INFO[format]?.mimeType ?? null;
}

export function isSupportedOfficeFormat(format) {
  return Object.prototype.hasOwnProperty.call(OFFICE_FORMAT_INFO, format);
}

/** Resolve the stored attachment's format from its filename or MIME type. */
export function officeFormatForAttachment(record) {
  return (
    officeFormatFromFilename(record?.filename ?? null) ??
    officeFormatFromMime(record?.mimeType ?? null)
  );
}

function bufferIncludesUtf16le(haystack, needle) {
  const ascii = Buffer.from(needle, "ascii");
  const utf16 = Buffer.alloc(ascii.length * 2);
  for (let index = 0; index < ascii.length; index += 1) {
    utf16[index * 2] = ascii[index];
    utf16[index * 2 + 1] = 0;
  }
  return haystack.includes(ascii) || haystack.includes(utf16);
}

function isOleCompoundFile(data) {
  const magic = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  return data.length >= 8 && data.subarray(0, 8).equals(magic);
}

function isZipPackage(data) {
  return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04;
}

function looksEncryptedCompound(data) {
  return (
    bufferIncludesUtf16le(data, "EncryptedPackage") ||
    bufferIncludesUtf16le(data, "EncryptionInfo") ||
    bufferIncludesUtf16le(data, "EncryptedSummary") ||
    bufferIncludesUtf16le(data, "StrongEncryptionDataSpace")
  );
}

function compoundStreamNames(cfb) {
  const names = new Set();
  for (const entry of cfb?.FileIndex ?? cfb?.FullPaths ?? []) {
    const raw = typeof entry?.name === "string" ? entry.name : "";
    if (!raw) continue;
    names.add(raw.replace(/^\/+/, "").toLowerCase());
  }
  return names;
}

function findCompoundStream(cfb, name) {
  const entry = CFB.find(cfb, `/${name}`);
  if (!entry || !entry.content) return null;
  return Buffer.from(entry.content);
}

function validateLegacyOle(format, data) {
  if (!isOleCompoundFile(data)) {
    throw new OfficeError(
      OFFICE_ERROR.INVALID_FILE,
      `file is not a legacy ${OFFICE_FORMAT_INFO[format].label} (OLE) document; it does not match its declared type`,
    );
  }
  if (looksEncryptedCompound(data)) {
    throw new OfficeError(
      OFFICE_ERROR.ENCRYPTED,
      `legacy .${format} document is encrypted or password-protected`,
    );
  }
  let cfb;
  try {
    cfb = CFB.read(data, { type: "buffer" });
  } catch {
    throw new OfficeError(
      OFFICE_ERROR.CORRUPT,
      `legacy .${format} document is corrupt or not a valid OLE compound file`,
    );
  }
  const names = compoundStreamNames(cfb);
  if (names.has("encryptedsummary") || names.has("encryptioninfo") || names.has("encryptedpackage")) {
    throw new OfficeError(
      OFFICE_ERROR.ENCRYPTED,
      `legacy .${format} document is encrypted or password-protected`,
    );
  }
  if (format === OFFICE_FORMAT.DOC) {
    const word = findCompoundStream(cfb, "WordDocument");
    if (!word) {
      throw new OfficeError(
        OFFICE_ERROR.INVALID_FILE,
        "file is an OLE compound document but has no WordDocument stream; it is not a legacy .doc document",
      );
    }
    if (word.length < 0x1a6) {
      throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .doc document is corrupt or truncated");
    }
    if (word.readUInt16LE(0) !== 0xa5ec) {
      throw new OfficeError(
        OFFICE_ERROR.INVALID_FILE,
        "file is an OLE compound document but its WordDocument stream is not a Word document",
      );
    }
    const flags = word.readUInt16LE(0x0a);
    if ((flags & 0x0100) !== 0) {
      throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "legacy .doc document is encrypted or password-protected");
    }
    const tableName = (flags & 0x0200) !== 0 ? "1Table" : "0Table";
    if (!findCompoundStream(cfb, tableName)) {
      throw new OfficeError(
        OFFICE_ERROR.CORRUPT,
        `legacy .doc document is corrupt: missing ${tableName} stream`,
      );
    }
    return;
  }
  const presentation = findCompoundStream(cfb, "PowerPoint Document");
  if (!presentation) {
    throw new OfficeError(
      OFFICE_ERROR.INVALID_FILE,
      "file is an OLE compound document but has no PowerPoint Document stream; it is not a legacy .ppt presentation",
    );
  }
  if (presentation.length < 8) {
    throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .ppt presentation is corrupt or truncated");
  }
  const firstRecordLength = presentation.readUInt32LE(4);
  if (firstRecordLength > presentation.length - 8) {
    throw new OfficeError(OFFICE_ERROR.CORRUPT, "legacy .ppt presentation is corrupt or truncated");
  }
}

const REQUIRED_ENTRIES = Object.freeze({
  docx: { path: "word/document.xml", root: "document" },
  pptx: { path: "ppt/presentation.xml", root: "presentation" },
  xlsx: { path: "xl/workbook.xml", root: "workbook" },
  xlsm: { path: "xl/workbook.xml", root: "workbook" },
});

/**
 * Verify that bytes really are the claimed office format. Rejects disguised
 * files, truncated/corrupt containers and password-protected documents.
 *
 * @param {string} format one of OFFICE_FORMAT
 * @param {Buffer} data
 */
export async function validateOfficeDocument(format, data) {
  if (!isSupportedOfficeFormat(format)) {
    throw new OfficeError(OFFICE_ERROR.UNSUPPORTED_FORMAT, `unsupported office format: ${format}`);
  }
  if (!Buffer.isBuffer(data)) {
    throw new OfficeError(OFFICE_ERROR.INVALID_FILE, "document data must be a Buffer");
  }
  if (data.length === 0) {
    throw new OfficeError(OFFICE_ERROR.CORRUPT, "document is empty");
  }

  if (format === OFFICE_FORMAT.PDF) {
    if (data.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new OfficeError(
        OFFICE_ERROR.INVALID_FILE,
        "file does not contain a PDF header; it does not match its declared type",
      );
    }
    const tail = data.subarray(Math.max(0, data.length - 4096)).toString("latin1");
    if (!tail.includes("%%EOF") || !/startxref\s+\d+/.test(tail)) {
      throw new OfficeError(
        OFFICE_ERROR.CORRUPT,
        "PDF document is truncated or corrupt (missing cross-reference trailer)",
      );
    }
    try {
      await PDFDocument.load(data, { ignoreEncryption: false, updateMetadata: false });
    } catch (error) {
      const mapped = mapOfficeError(error, {
        code: OFFICE_ERROR.CORRUPT,
        message: "PDF document is corrupt or could not be parsed",
      });
      if (mapped.code === OFFICE_ERROR.ENCRYPTED) {
        throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "PDF document is encrypted or password-protected");
      }
      if (data.includes(Buffer.from("/Encrypt"))) {
        throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "PDF document is encrypted or password-protected");
      }
      throw new OfficeError(OFFICE_ERROR.CORRUPT, "PDF document is corrupt or could not be parsed");
    }
    return;
  }

  if (format === OFFICE_FORMAT.DOC || format === OFFICE_FORMAT.PPT) {
    validateLegacyOle(format, data);
    return;
  }

  if (format === OFFICE_FORMAT.XLS) {
    if (!isOleCompoundFile(data)) {
      throw new OfficeError(
        OFFICE_ERROR.INVALID_FILE,
        "file is not a legacy Excel .xls (OLE) workbook; it does not match its declared type",
      );
    }
    if (looksEncryptedCompound(data)) {
      throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "legacy .xls workbook is encrypted or password-protected");
    }
    try {
      XLSX.read(data, { type: "buffer", cellFormula: true, cellDates: true, sheetRows: 1 });
    } catch (error) {
      const mapped = mapOfficeError(error, {
        code: OFFICE_ERROR.CORRUPT,
        message: "legacy .xls workbook is corrupt or could not be parsed",
      });
      throw new OfficeError(mapped.code, mapped.message === "document is encrypted or password-protected"
        ? "legacy .xls workbook is encrypted or password-protected"
        : "legacy .xls workbook is corrupt or could not be parsed");
    }
    return;
  }

  const required = REQUIRED_ENTRIES[format];
  if (!isZipPackage(data)) {
    if (isOleCompoundFile(data)) {
      if (looksEncryptedCompound(data)) {
        throw new OfficeError(
          OFFICE_ERROR.ENCRYPTED,
          `${OFFICE_FORMAT_INFO[format].label} document is encrypted or password-protected`,
        );
      }
      throw new OfficeError(
        OFFICE_ERROR.INVALID_FILE,
        `file is an OLE binary document, not a valid ${OFFICE_FORMAT_INFO[format].label} package`,
      );
    }
    throw new OfficeError(
      OFFICE_ERROR.INVALID_FILE,
      `file does not have a ZIP (OOXML) header; it does not match its declared ${format} type`,
    );
  }

  let zip;
  try {
    zip = await JSZip.loadAsync(data, {
      checkCRC32: false,
      // Reject absurd archive entry counts before extraction.
      createFolders: false,
    });
  } catch (error) {
    throw mapOfficeError(error, {
      code: OFFICE_ERROR.CORRUPT,
      message: `${OFFICE_FORMAT_INFO[format].label} document is corrupt or not a valid ZIP package`,
    });
  }
  const names = Object.keys(zip.files);
  if (names.includes("EncryptionInfo") || names.includes("EncryptedPackage")) {
    throw new OfficeError(OFFICE_ERROR.ENCRYPTED, "document is encrypted or password-protected");
  }
  if (names.length > 20_000) {
    throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "document archive contains too many parts");
  }
  if (!zip.file(required.path)) {
    throw new OfficeError(
      OFFICE_ERROR.INVALID_FILE,
      `file is a ZIP archive but is missing ${required.path}; it is not a valid ${format} document`,
    );
  }
  try {
    const xml = await zip.file(required.path).async("string");
    if (!/<[A-Za-z_:]/.test(xml)) {
      throw new Error("required XML part is empty");
    }
    let document;
    try {
      document = new DOMParser({
        onError(level, message) {
          if (level === "fatalError" || level === "error") throw new Error(message);
        },
      }).parseFromString(xml, "application/xml");
    } catch {
      throw new Error("required XML part is malformed");
    }
    const root = document?.documentElement;
    const rootName = String(root?.localName ?? root?.nodeName ?? "").replace(/^.*:/, "");
    if (!root || rootName !== required.root) {
      throw new Error("required XML part has an unexpected root element");
    }
  } catch {
    throw new OfficeError(
      OFFICE_ERROR.CORRUPT,
      `${OFFICE_FORMAT_INFO[format].label} document is corrupt: ${required.path} could not be read`,
    );
  }
}

/** Validate the declared MIME and extension pair before touching the bytes. */
export function assertOfficeTypeConsistency({ format, mimeType, filename }) {
  const mimeFormat = officeFormatFromMime(mimeType);
  if (mimeType && !mimeFormat) {
    throw new OfficeError(
      OFFICE_ERROR.UNSUPPORTED_TYPE,
      "unsupported office attachment MIME type",
    );
  }
  if (mimeFormat && mimeFormat !== format) {
    throw new OfficeError(
      OFFICE_ERROR.UNSUPPORTED_TYPE,
      `attachment MIME type does not match the .${extensionForFormat(format)} extension`,
    );
  }
  if (typeof filename === "string" && filename.length > 0) {
    const extension = filename.includes(".") ? filename.slice(filename.lastIndexOf(".") + 1).toLowerCase() : "";
    if (officeFormatFromFilename(filename) !== format) {
      throw new OfficeError(
        OFFICE_ERROR.UNSUPPORTED_TYPE,
        `attachment extension does not match ${OFFICE_FORMAT_INFO[format].label} (expected .${extensionForFormat(format)}${
          extension ? `, got .${extension}` : ""
        })`,
      );
    }
  }
}
