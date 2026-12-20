import type { AttachmentKind } from "../api/types";

/**
 * Client-side mirror of the server's AGT-127 attachment allowlist and limits.
 * The server remains authoritative; these checks exist so a user sees an
 * actionable reason before bytes are uploaded, not to replace enforcement.
 */
export const ATTACHMENT_LIMITS = Object.freeze({
  maxFileBytes: 8 * 1024 * 1024,
  maxTextFileBytes: 2 * 1024 * 1024,
  maxAttachmentsPerMessage: 6,
  maxImagesPerMessage: 4,
});

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const TEXT_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);
const OFFICE_TYPES: Record<string, string> = {
  "application/msword": "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/pdf": "application/pdf",
  "application/vnd.ms-powerpoint": "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel.sheet.macroenabled.12":
    "application/vnd.ms-excel.sheet.macroEnabled.12",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.macroenabled.12":
    "application/vnd.ms-excel.sheet.macroEnabled.12",
  "application/vnd.ms-excel": "application/vnd.ms-excel",
};

const EXTENSION_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  xls: "application/vnd.ms-excel",
};

export interface AttachmentFileInfo {
  name: string;
  type: string;
  size: number;
}

export interface ClassifiedAttachment {
  kind: AttachmentKind;
  mimeType: string;
}

function normalizeMime(value: string): string {
  return String(value ?? "").split(";")[0].trim().toLowerCase();
}

function mimeFromFilename(name: string): string | null {
  const dot = name.lastIndexOf(".");
  if (dot === -1) return null;
  return EXTENSION_TYPES[name.slice(dot + 1).toLowerCase()] ?? null;
}

/**
 * Resolve a file to a supported kind. A declared MIME type wins; an absent or
 * generic `application/octet-stream` type falls back to the filename extension,
 * mirroring how browsers report `.md`/`.txt` files. Unknown declared types are
 * refused instead of guessed.
 */
export function classifyAttachment(file: AttachmentFileInfo): ClassifiedAttachment | null {
  const declared = normalizeMime(file.type);
  if (IMAGE_TYPES.has(declared)) return { kind: "image", mimeType: declared };
  if (TEXT_TYPES.has(declared)) return { kind: "text", mimeType: declared };
  if (Object.prototype.hasOwnProperty.call(OFFICE_TYPES, declared)) {
    return { kind: "office", mimeType: OFFICE_TYPES[declared] };
  }
  if (declared !== "" && declared !== "application/octet-stream") return null;
  const inferred = mimeFromFilename(file.name ?? "");
  if (!inferred) return null;
  if (IMAGE_TYPES.has(inferred)) return { kind: "image", mimeType: inferred };
  if (TEXT_TYPES.has(inferred)) return { kind: "text", mimeType: inferred };
  return { kind: "office", mimeType: OFFICE_TYPES[inferred.toLowerCase()] ?? inferred };
}

export function attachmentAccept(supportsVision: boolean): string {
  const text = "text/plain,text/markdown,text/csv,application/json,.md,.markdown,.txt,.csv,.json";
  const office =
    "application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document," +
    "application/pdf,application/vnd.ms-powerpoint," +
    "application/vnd.openxmlformats-officedocument.presentationml.presentation," +
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet," +
    "application/vnd.ms-excel.sheet.macroEnabled.12,application/vnd.ms-excel," +
    ".doc,.docx,.pdf,.ppt,.pptx,.xlsx,.xlsm,.xls";
  const base = `${text},${office}`;
  return supportsVision ? `image/png,image/jpeg,image/webp,${base}` : base;
}

/** Visible fallback when a thumbnail cannot be decoded instead of a black box. */
export const ATTACHMENT_THUMB_FAILURE_LABEL = "预览失败";

export type AttachmentRejectionCode =
  | "unsupported_type"
  | "vision_required"
  | "file_too_large"
  | "text_too_large"
  | "too_many_attachments"
  | "too_many_images";

export interface AttachmentRejection {
  ok: false;
  code: AttachmentRejectionCode;
  reason: string;
  file: string;
}

export interface AttachmentAcceptance extends ClassifiedAttachment {
  ok: true;
}

export type AttachmentValidation = AttachmentAcceptance | AttachmentRejection;

function displayName(file: AttachmentFileInfo): string {
  return file.name || "未命名文件";
}

/**
 * Validate one selected file against the current message/model. `existing`
 * describes attachments already selected for the same message.
 */
export function validateAttachment(
  file: AttachmentFileInfo,
  {
    existing = [],
    supportsVision = false,
  }: { existing?: readonly { kind: AttachmentKind }[]; supportsVision?: boolean } = {},
): AttachmentValidation {
  const classified = classifyAttachment(file);
  if (!classified) {
    return {
      ok: false,
      code: "unsupported_type",
      reason: `${displayName(file)} 类型不受支持；仅支持 PNG/JPG/WebP 图片、文本类文件和 DOC/DOCX/PDF/PPT/PPTX/XLSX/XLSM/XLS 办公文档。`,
      file: displayName(file),
    };
  }
  if (classified.kind === "image" && !supportsVision) {
    return {
      ok: false,
      code: "vision_required",
      reason: "当前模型不支持图片，请切换到支持视觉的模型后再插入图片。",
      file: displayName(file),
    };
  }
  if (classified.kind === "text" && file.size > ATTACHMENT_LIMITS.maxTextFileBytes) {
    return {
      ok: false,
      code: "text_too_large",
      reason: `${displayName(file)} 超过文本文件上限 2 MB。`,
      file: displayName(file),
    };
  }
  if ((classified.kind === "image" || classified.kind === "office") && file.size > ATTACHMENT_LIMITS.maxFileBytes) {
    return {
      ok: false,
      code: "file_too_large",
      reason: `${displayName(file)} 超过单文件上限 8 MB。`,
      file: displayName(file),
    };
  }
  if (existing.length >= ATTACHMENT_LIMITS.maxAttachmentsPerMessage) {
    return {
      ok: false,
      code: "too_many_attachments",
      reason: `每条消息最多 ${ATTACHMENT_LIMITS.maxAttachmentsPerMessage} 个附件。`,
      file: displayName(file),
    };
  }
  if (
    classified.kind === "image" &&
    existing.filter((entry) => entry.kind === "image").length >= ATTACHMENT_LIMITS.maxImagesPerMessage
  ) {
    return {
      ok: false,
      code: "too_many_images",
      reason: `每条消息最多 ${ATTACHMENT_LIMITS.maxImagesPerMessage} 张图片。`,
      file: displayName(file),
    };
  }
  return { ok: true, ...classified };
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Server truncates text extraction under a fixed budget; say so explicitly. */
export function truncationNotice(truncatedAttachmentIds: readonly string[] | undefined): string | null {
  if (!truncatedAttachmentIds || truncatedAttachmentIds.length === 0) return null;
  return "附件内容超出服务端处理上限，已截断后发送给模型。";
}
