/**
 * Office document facade (AGT-151).
 *
 * All formats are parsed/generated inside the Node process with pure-JS npm
 * dependencies. No system Office binary, LibreOffice, Python or external
 * conversion service is used.
 */
export { OFFICE_ERROR, OfficeError, mapOfficeError } from "./errors.mjs";
export {
  OFFICE_FORMAT,
  OFFICE_FORMAT_INFO,
  OFFICE_LIMITS,
  assertOfficeTypeConsistency,
  extensionForFormat,
  isSupportedOfficeFormat,
  mimeTypeForFormat,
  normalizeMimeType,
  officeFormatForAttachment,
  officeFormatFromFilename,
  officeFormatFromMime,
  validateOfficeDocument,
} from "./formats.mjs";
export { extractDoc, extractPpt, parsePptStream } from "./legacy.mjs";
export { extractDocx, createDocxBuffer, editDocxBuffer } from "./docx.mjs";
export {
  analyzePdf,
  extractPdf,
  createPdfBuffer,
  mergePdfBuffers,
  splitPdfBuffer,
  fillPdfFormBuffer,
  renderPdfOcrPages,
} from "./pdf.mjs";
export { extractPptx, createPptxBuffer, editPptxBuffer } from "./pptx.mjs";
export { extractSpreadsheet, createXlsxBuffer, editXlsxBuffer } from "./spreadsheet.mjs";
export { extractOfficeDocument } from "./extract.mjs";
export { OFFICE_TOOL_NAMES, createOfficeTools } from "./tools.mjs";
