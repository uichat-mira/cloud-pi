/**
 * Format dispatch for office document extraction (AGT-151).
 */
import { OFFICE_ERROR, OfficeError } from "./errors.mjs";
import { OFFICE_FORMAT } from "./formats.mjs";
import { extractDocx } from "./docx.mjs";
import { extractDoc, extractPpt } from "./legacy.mjs";
import { extractPdf } from "./pdf.mjs";
import { extractPptx } from "./pptx.mjs";
import { extractSpreadsheet } from "./spreadsheet.mjs";

/**
 * Extract readable text from one office document, dispatching by format.
 * @param {string} format
 * @param {Buffer} data
 * @returns {Promise<string>}
 */
export async function extractOfficeDocument(format, data) {
  switch (format) {
    case OFFICE_FORMAT.DOC:
      return await extractDoc(data);
    case OFFICE_FORMAT.DOCX:
      return await extractDocx(data);
    case OFFICE_FORMAT.PDF:
      return await extractPdf(data);
    case OFFICE_FORMAT.PPT:
      return await extractPpt(data);
    case OFFICE_FORMAT.PPTX:
      return await extractPptx(data);
    case OFFICE_FORMAT.XLSX:
    case OFFICE_FORMAT.XLSM:
    case OFFICE_FORMAT.XLS:
      return await extractSpreadsheet(data, format);
    default:
      throw new OfficeError(OFFICE_ERROR.UNSUPPORTED_FORMAT, `unsupported office format: ${format}`);
  }
}
