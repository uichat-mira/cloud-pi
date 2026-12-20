/**
 * Spreadsheet parsing and generation (AGT-151).
 *
 * XLSX/XLSM reading and XLSX generation/editing use ExcelJS (pure JS): sheet
 * names, cell coordinates, values, formula text, number/date formats and basic
 * styles are supported. Legacy .xls reading uses SheetJS. Macro execution and
 * chart generation are explicitly out of scope; see the AGT-151 document.
 */
import ExcelJS from "exceljs";
import XLSX from "xlsx";
import { OFFICE_ERROR, OfficeError, mapOfficeError } from "./errors.mjs";
import { OFFICE_FORMAT, OFFICE_LIMITS } from "./formats.mjs";
import { TextBuilder } from "./xml.mjs";

function columnLetter(columnNumber) {
  let value = columnNumber;
  let letters = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

function cellAddress(row, column) {
  return `${columnLetter(column)}${row}`;
}

function normalizeFormula(formula) {
  const value = String(formula ?? "").trim();
  if (value.length === 0) return "";
  return value.startsWith("=") ? value : `=${value}`;
}

function formatDate(value) {
  try {
    return value.toISOString();
  } catch {
    return String(value);
  }
}

function formatExcelValue(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return formatDate(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text ?? "").join("");
    if (typeof value.text === "string") return value.text;
    if (typeof value.result !== "undefined") return formatExcelValue(value.result);
    if (typeof value.formula === "string") return "";
    if (typeof value.error === "string") return value.error;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function formatExcelJsCell(cell) {
  const raw = cell.value;
  let formula = null;
  if (raw && typeof raw === "object" && !(raw instanceof Date)) {
    if (typeof raw.formula === "string") formula = raw.formula;
    else if (typeof raw.sharedFormula === "string") formula = raw.sharedFormula;
  }
  if (!formula && typeof cell.formula === "string") formula = cell.formula;
  let display = "";
  if (raw && typeof raw === "object" && !(raw instanceof Date) && typeof raw.formula === "string") {
    display = formatExcelValue(raw.result);
  } else {
    display = formatExcelValue(raw);
  }
  const parts = [];
  if (formula) {
    const normalized = normalizeFormula(formula);
    if (display !== "") parts.push(`${display} [formula: ${normalized}]`);
    else parts.push(`[formula: ${normalized}]`);
  } else {
    parts.push(display);
  }
  return parts.join(" ");
}

function formatSheetJsCell(cell) {
  let value = "";
  if (cell.t === "d" || cell.v instanceof Date) value = formatDate(cell.v instanceof Date ? cell.v : new Date(cell.v));
  else if (cell.t === "e") value = typeof cell.w === "string" ? cell.w : String(cell.v ?? "#ERROR");
  else if (typeof cell.v === "undefined" || cell.v === null) value = "";
  else if (typeof cell.v === "number" || typeof cell.v === "boolean") value = String(cell.v);
  else value = String(cell.v);
  if (typeof cell.f === "string" && cell.f.length > 0) {
    const formula = normalizeFormula(cell.f);
    return value !== "" ? `${value} [formula: ${formula}]` : `[formula: ${formula}]`;
  }
  return value;
}

function safeWorksheetName(name, index, seen) {
  if (name === undefined || name === null || name === "") return `Sheet${index + 1}`;
  if (typeof name !== "string") {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `sheet ${index + 1} name must be a string`);
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 31) {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `sheet ${index + 1} name must be 1-31 characters`);
  }
  if (/[\[\]:*?/\\]/.test(trimmed)) {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `sheet ${index + 1} name contains invalid characters`);
  }
  if (seen.has(trimmed.toLowerCase())) {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `duplicate sheet name: ${trimmed}`);
  }
  seen.add(trimmed.toLowerCase());
  return trimmed;
}

function extractXlsxWithExcelJs(data) {
  const workbook = new ExcelJS.Workbook();
  return workbook.xlsx.load(data).then(() => {
    const builder = new TextBuilder();
    const worksheets = workbook.worksheets ?? [];
    if (worksheets.length === 0) {
      builder.line("[empty workbook / 空工作簿]");
      return builder.toString();
    }
    for (let sheetIndex = 0; sheetIndex < worksheets.length; sheetIndex += 1) {
      if (sheetIndex >= OFFICE_LIMITS.maxSheets) {
        builder.line(`[truncated: more than ${OFFICE_LIMITS.maxSheets} sheets]`);
        break;
      }
      if (builder.truncated) break;
      const worksheet = worksheets[sheetIndex];
      builder.line(`## Sheet: ${worksheet.name}`);
      const maxRow = Math.min(worksheet.rowCount ?? 0, OFFICE_LIMITS.maxRowsPerSheet);
      let cells = 0;
      let sheetTruncated = false;
      for (let rowNumber = 1; rowNumber <= maxRow && !builder.truncated; rowNumber += 1) {
        const row = worksheet.getRow(rowNumber);
        let rowText = "";
        row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
          if (builder.truncated || sheetTruncated) return;
          if (cells >= OFFICE_LIMITS.maxCellsPerSheet) {
            sheetTruncated = true;
            return;
          }
          let text;
          try {
            text = formatExcelJsCell(cell);
          } catch {
            return;
          }
          if (text === "") return;
          cells += 1;
          rowText += `${cellAddress(rowNumber, colNumber)}: ${text.replace(/\r?\n/g, " ")}\n`;
        });
        if (rowText) builder.add(rowText);
        if (sheetTruncated) break;
      }
      if ((worksheet.rowCount ?? 0) > maxRow) {
        builder.line(`[truncated: sheet ${worksheet.name} exceeds ${OFFICE_LIMITS.maxRowsPerSheet} rows]`);
      }
      if (sheetTruncated) {
        builder.line(`[truncated: sheet ${worksheet.name} exceeds ${OFFICE_LIMITS.maxCellsPerSheet} cells]`);
      }
      if (cells === 0 && !sheetTruncated) builder.line("(empty sheet / 空工作表)");
    }
    return builder.toString();
  });
}

function extractXlsWithSheetJs(data) {
  let workbook;
  try {
    workbook = XLSX.read(data, {
      type: "buffer",
      cellFormula: true,
      cellDates: true,
      sheetRows: OFFICE_LIMITS.maxRowsPerSheet,
    });
  } catch (error) {
    throw mapOfficeError(error, {
      code: OFFICE_ERROR.CORRUPT,
      message: "legacy .xls workbook is corrupt or could not be parsed",
    });
  }
  const builder = new TextBuilder();
  const names = workbook.SheetNames ?? [];
  if (names.length === 0) {
    builder.line("[empty workbook / 空工作簿]");
    return builder.toString();
  }
  for (let sheetIndex = 0; sheetIndex < names.length; sheetIndex += 1) {
    if (sheetIndex >= OFFICE_LIMITS.maxSheets) {
      builder.line(`[truncated: more than ${OFFICE_LIMITS.maxSheets} sheets]`);
      break;
    }
    if (builder.truncated) break;
    const name = names[sheetIndex];
    const sheet = workbook.Sheets[name];
    builder.line(`## Sheet: ${name}`);
    if (!sheet || !sheet["!ref"]) {
      builder.line("(empty sheet / 空工作表)");
      continue;
    }
    let range;
    try {
      range = XLSX.utils.decode_range(sheet["!ref"]);
    } catch {
      builder.line("(empty sheet / 空工作表)");
      continue;
    }
    const startRow = Math.max(1, range.s.r + 1);
    const endRow = Math.min(range.e.r + 1, OFFICE_LIMITS.maxRowsPerSheet);
    const startCol = Math.max(0, range.s.c);
    const endCol = Math.min(range.e.c, OFFICE_LIMITS.maxTableColumns - 1);
    let cells = 0;
    let sheetTruncated = false;
    for (let row = startRow; row <= endRow && !builder.truncated; row += 1) {
      for (let col = startCol; col <= endCol; col += 1) {
        if (cells >= OFFICE_LIMITS.maxCellsPerSheet) {
          sheetTruncated = true;
          break;
        }
        const address = XLSX.utils.encode_cell({ r: row - 1, c: col });
        const cell = sheet[address];
        if (!cell) continue;
        const text = formatSheetJsCell(cell);
        if (text === "") continue;
        cells += 1;
        builder.line(`${address}: ${text.replace(/\r?\n/g, " ")}`);
      }
      if (sheetTruncated) break;
    }
    if (range.e.r + 1 > endRow) {
      builder.line(`[truncated: sheet ${name} exceeds ${OFFICE_LIMITS.maxRowsPerSheet} rows]`);
    }
    if (sheetTruncated) {
      builder.line(`[truncated: sheet ${name} exceeds ${OFFICE_LIMITS.maxCellsPerSheet} cells]`);
    }
    if (cells === 0 && !sheetTruncated) builder.line("(empty sheet / 空工作表)");
  }
  return builder.toString();
}

/** Extract text from XLSX/XLSM (ExcelJS) or legacy XLS (SheetJS). */
export async function extractSpreadsheet(data, format = OFFICE_FORMAT.XLSX) {
  if (format === OFFICE_FORMAT.XLS) {
    return extractXlsWithSheetJs(data);
  }
  try {
    return await extractXlsxWithExcelJs(data);
  } catch (error) {
    throw mapOfficeError(error, {
      code: OFFICE_ERROR.CORRUPT,
      message: "spreadsheet is corrupt or could not be parsed",
    });
  }
}

function normalizeArgb(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{6}$/.test(trimmed)) return `FF${trimmed.toUpperCase()}`;
  if (/^[0-9a-fA-F]{8}$/.test(trimmed)) return trimmed.toUpperCase();
  return null;
}

function applyCellFormatting(cell, descriptor) {
  if (!descriptor || typeof descriptor !== "object") return;
  if (typeof descriptor.numberFormat === "string" && descriptor.numberFormat.length > 0) {
    cell.numFmt = descriptor.numberFormat;
  }
  const font = { ...(cell.font && typeof cell.font === "object" ? cell.font : {}) };
  let fontChanged = false;
  if (descriptor.bold === true) {
    font.bold = true;
    fontChanged = true;
  }
  if (descriptor.italic === true) {
    font.italic = true;
    fontChanged = true;
  }
  if (Number.isFinite(descriptor.fontSize) && descriptor.fontSize > 0) {
    font.size = Math.min(96, Math.max(6, Number(descriptor.fontSize)));
    fontChanged = true;
  }
  const fontColor = normalizeArgb(descriptor.fontColor);
  if (fontColor) {
    font.color = { argb: fontColor };
    fontChanged = true;
  }
  if (fontChanged) cell.font = font;
  const fillColor = normalizeArgb(descriptor.fillColor);
  if (fillColor) {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fillColor } };
  }
  const horizontal = descriptor.horizontal ?? descriptor.align;
  const vertical = descriptor.vertical ?? descriptor.valign;
  if (typeof horizontal === "string" || typeof vertical === "string" || typeof descriptor.wrapText === "boolean") {
    const alignment = { ...(cell.alignment && typeof cell.alignment === "object" ? cell.alignment : {}) };
    if (typeof horizontal === "string") alignment.horizontal = horizontal;
    if (typeof vertical === "string") alignment.vertical = vertical;
    if (typeof descriptor.wrapText === "boolean") alignment.wrapText = descriptor.wrapText;
    cell.alignment = alignment;
  }
}

function setCellValue(cell, descriptor) {
  if (!descriptor || typeof descriptor !== "object") {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "cell descriptor must be an object");
  }
  if (typeof descriptor.formula === "string" && descriptor.formula.trim().length > 0) {
    const formula = descriptor.formula.trim().replace(/^=/, "");
    const value = { formula };
    if (descriptor.value !== undefined && descriptor.value !== null) {
      if (["string", "number", "boolean"].includes(typeof descriptor.value)) value.result = descriptor.value;
    }
    cell.value = value;
  } else if (descriptor.value !== undefined) {
    if (descriptor.valueType === "date" || descriptor.value instanceof Date) {
      const date = descriptor.value instanceof Date ? descriptor.value : new Date(String(descriptor.value));
      if (Number.isNaN(date.getTime())) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `invalid date value for cell: ${descriptor.value}`);
      }
      cell.value = date;
      if (typeof descriptor.numberFormat !== "string") cell.numFmt = "yyyy-mm-dd";
    } else if (descriptor.valueType === "number") {
      const number = Number(descriptor.value);
      if (!Number.isFinite(number)) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `invalid number value for cell: ${descriptor.value}`);
      }
      cell.value = number;
    } else if (typeof descriptor.value === "object" && descriptor.value !== null) {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "cell value must be a string, number, boolean, date or null");
    } else {
      cell.value = descriptor.value;
    }
  } else if (descriptor.clear === true) {
    cell.value = null;
  }
  applyCellFormatting(cell, descriptor);
}

function resolveCell(worksheet, descriptor) {
  if (typeof descriptor.cell === "string" && /^[A-Za-z]{1,3}[1-9][0-9]*$/.test(descriptor.cell.trim())) {
    return worksheet.getCell(descriptor.cell.trim().toUpperCase());
  }
  const row = descriptor.row;
  const column = descriptor.column;
  if (!Number.isInteger(row) || row < 1 || row > 1_048_576 || !Number.isInteger(column) || column < 1 || column > 16_384) {
    throw new OfficeError(
      OFFICE_ERROR.INVALID_ARGUMENT,
      "cell must be an A1 address or row/column must be positive 1-based integers",
    );
  }
  return worksheet.getCell(row, column);
}

/**
 * Generate a multi-sheet XLSX workbook. Charts are not generated by the
 * selected library; callers get an explicit documented limitation.
 */
export async function createXlsxBuffer(input = {}) {
  try {
    const sheets = Array.isArray(input.sheets) && input.sheets.length > 0 ? input.sheets : [{ name: "Sheet1" }];
    if (
      input.charts !== undefined ||
      input.sheets?.some((sheet) => sheet && typeof sheet === "object" && (sheet.charts !== undefined || sheet.chart !== undefined))
    ) {
      throw new OfficeError(
        OFFICE_ERROR.UNSUPPORTED_FORMAT,
        "XLSX chart generation is not supported by the selected library; no chart was created",
      );
    }
    if (sheets.length > OFFICE_LIMITS.maxSheets) {
      throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `workbook has too many sheets (max ${OFFICE_LIMITS.maxSheets})`);
    }
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Cloud Pi";
    workbook.created = new Date();
    const seenNames = new Set();
    for (let sheetIndex = 0; sheetIndex < sheets.length; sheetIndex += 1) {
      const sheetInput = sheets[sheetIndex];
      if (!sheetInput || typeof sheetInput !== "object") {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `sheet ${sheetIndex + 1} must be an object`);
      }
      const name = safeWorksheetName(sheetInput.name, sheetIndex, seenNames);
      const worksheet = workbook.addWorksheet(name);
      const rows = sheetInput.rows ?? [];
      if (!Array.isArray(rows)) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `sheet ${name} rows must be an array`);
      }
      if (rows.length > OFFICE_LIMITS.maxRowsPerSheet) {
        throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `sheet ${name} has too many rows`);
      }
      let cellCount = 0;
      rows.forEach((row, rowIndex) => {
        if (!Array.isArray(row)) {
          throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `sheet ${name} row ${rowIndex + 1} must be an array`);
        }
        if (row.length > OFFICE_LIMITS.maxTableColumns) {
          throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `sheet ${name} row ${rowIndex + 1} has too many columns`);
        }
        row.forEach((value, columnIndex) => {
          if (value === null || value === undefined) return;
          if (typeof value === "object" && !(value instanceof Date)) {
            throw new OfficeError(
              OFFICE_ERROR.INVALID_ARGUMENT,
              `sheet ${name} row ${rowIndex + 1} column ${columnIndex + 1} must be a primitive or Date`,
            );
          }
          cellCount += 1;
          if (cellCount > OFFICE_LIMITS.maxCellsPerSheet) {
            throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `sheet ${name} has too many cells`);
          }
          const cell = worksheet.getCell(rowIndex + 1, columnIndex + 1);
          if (value instanceof Date) {
            cell.value = value;
            if (!cell.numFmt) cell.numFmt = "yyyy-mm-dd";
          } else {
            cell.value = value;
          }
        });
      });
      const cells = sheetInput.cells ?? [];
      if (!Array.isArray(cells)) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `sheet ${name} cells must be an array`);
      }
      if (cells.length > OFFICE_LIMITS.maxCellsPerSheet) {
        throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, `sheet ${name} has too many cell descriptors`);
      }
      for (const descriptor of cells) {
        const cell = resolveCell(worksheet, descriptor ?? {});
        setCellValue(cell, descriptor);
      }
      const columns = sheetInput.columns ?? [];
      if (!Array.isArray(columns)) {
        throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `sheet ${name} columns must be an array`);
      }
      columns.forEach((column, index) => {
        const width = typeof column === "number" ? column : column?.width;
        if (Number.isFinite(width) && width > 0) {
          worksheet.getColumn(index + 1).width = Math.min(255, Number(width));
        }
      });
    }
    return Buffer.from(await workbook.xlsx.writeBuffer());
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "XLSX generation failed" });
  }
}

/** Edit cells/formulas in a copy of an existing XLSX buffer. */
export async function editXlsxBuffer(sourceBuffer, operations = []) {
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "operations must be a non-empty array");
  }
  if (operations.length > OFFICE_LIMITS.maxOperations) {
    throw new OfficeError(OFFICE_ERROR.LIMIT_EXCEEDED, "too many edit operations");
  }
  let workbook;
  try {
    workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(sourceBuffer);
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.CORRUPT, message: "source spreadsheet is corrupt or not XLSX" });
  }
  for (const operation of operations) {
    if (!operation || typeof operation !== "object") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, "each operation must be an object");
    }
    const type = operation.type === undefined ? "set_cell" : operation.type;
    if (type !== "set_cell") {
      throw new OfficeError(OFFICE_ERROR.INVALID_ARGUMENT, `unsupported XLSX edit operation: ${type}`);
    }
    let worksheet;
    if (typeof operation.sheet === "string" && operation.sheet.length > 0) {
      worksheet = workbook.getWorksheet(operation.sheet);
      if (!worksheet) throw new OfficeError(OFFICE_ERROR.NOT_FOUND, `worksheet not found: ${operation.sheet}`);
    } else {
      worksheet = workbook.worksheets[0];
      if (!worksheet) throw new OfficeError(OFFICE_ERROR.NOT_FOUND, "workbook has no worksheet");
    }
    const cell = resolveCell(worksheet, operation);
    setCellValue(cell, operation);
  }
  try {
    return Buffer.from(await workbook.xlsx.writeBuffer());
  } catch (error) {
    throw mapOfficeError(error, { code: OFFICE_ERROR.GENERATION_FAILED, message: "XLSX edit failed" });
  }
}
