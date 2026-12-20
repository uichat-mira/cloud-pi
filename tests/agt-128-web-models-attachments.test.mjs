/**
 * AGT-128: Web model switch + attachment insert protocol layer.
 *
 * Browser rendering, real provider vision answers and the manual walkthrough
 * remain separate evidence. These tests protect the pure allowlist, gating,
 * truncation copy and model-resolution behavior the UI depends on.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  ATTACHMENT_LIMITS,
  ATTACHMENT_THUMB_FAILURE_LABEL,
  attachmentAccept,
  classifyAttachment,
  formatFileSize,
  truncationNotice,
  validateAttachment,
} from "../web/src/lib/attachments.ts";
import { currentModel, modelLabel, modelSupportsVision } from "../web/src/lib/models.ts";

function file(name, type, size) {
  return { name, type, size };
}

test("AGT-128 classifies supported images and text files by type or extension", () => {
  assert.deepEqual(classifyAttachment(file("a.png", "image/png", 10)), { kind: "image", mimeType: "image/png" });
  assert.deepEqual(classifyAttachment(file("b.JPG", "image/jpeg", 10)), { kind: "image", mimeType: "image/jpeg" });
  assert.deepEqual(classifyAttachment(file("notes.md", "", 10)), { kind: "text", mimeType: "text/markdown" });
  assert.deepEqual(classifyAttachment(file("data.json", "application/octet-stream", 10)), {
    kind: "text",
    mimeType: "application/json",
  });
  assert.deepEqual(classifyAttachment(file("readme.txt", "text/plain; charset=utf-8", 10)), {
    kind: "text",
    mimeType: "text/plain",
  });
  assert.deepEqual(classifyAttachment(file("report.pdf", "application/pdf", 10)), {
    kind: "office",
    mimeType: "application/pdf",
  });
  assert.deepEqual(classifyAttachment(file("plan.docx", "", 10)), {
    kind: "office",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  assert.deepEqual(
    classifyAttachment(file("sheet.xlsm", "application/vnd.ms-excel.sheet.macroEnabled.12", 10)),
    { kind: "office", mimeType: "application/vnd.ms-excel.sheet.macroEnabled.12" },
  );
  assert.equal(classifyAttachment(file("archive.zip", "", 10)), null);
});

test("AGT-128 image selection requires a vision-capable model", () => {
  const image = file("cat.png", "image/png", 100);
  const blocked = validateAttachment(image, { supportsVision: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "vision_required");
  assert.match(blocked.reason, /不支持图片/);

  const allowed = validateAttachment(image, { supportsVision: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.kind, "image");

  const text = file("notes.txt", "text/plain", 100);
  assert.equal(validateAttachment(text, { supportsVision: false }).ok, true);
});

test("AGT-128 enforces the server attachment and image count limits", () => {
  const textFiles = Array.from({ length: ATTACHMENT_LIMITS.maxAttachmentsPerMessage }, () => ({ kind: "text" }));
  const tooMany = validateAttachment(file("x.txt", "text/plain", 10), { existing: textFiles, supportsVision: true });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, "too_many_attachments");

  const imageFiles = Array.from({ length: ATTACHMENT_LIMITS.maxImagesPerMessage }, () => ({ kind: "image" }));
  const tooManyImages = validateAttachment(file("x.png", "image/png", 10), {
    existing: imageFiles,
    supportsVision: true,
  });
  assert.equal(tooManyImages.ok, false);
  assert.equal(tooManyImages.code, "too_many_images");
});

test("AGT-128 enforces per-kind file size limits before upload", () => {
  const bigImage = validateAttachment(
    file("big.png", "image/png", ATTACHMENT_LIMITS.maxFileBytes + 1),
    { supportsVision: true },
  );
  assert.equal(bigImage.ok, false);
  assert.equal(bigImage.code, "file_too_large");

  const bigText = validateAttachment(
    file("big.txt", "text/plain", ATTACHMENT_LIMITS.maxTextFileBytes + 1),
    { supportsVision: true },
  );
  assert.equal(bigText.ok, false);
  assert.equal(bigText.code, "text_too_large");

  const maxText = validateAttachment(
    file("ok.txt", "text/plain", ATTACHMENT_LIMITS.maxTextFileBytes),
    { supportsVision: true },
  );
  assert.equal(maxText.ok, true);
});

test("AGT-128 vision gating also drives the file picker accept list", () => {
  assert.match(attachmentAccept(true), /image\/png/);
  assert.match(attachmentAccept(true), /text\/plain/);
  assert.doesNotMatch(attachmentAccept(false), /image\//);
  assert.match(attachmentAccept(false), /application\/json/);
  assert.match(attachmentAccept(false), /application\/pdf/);
  assert.match(attachmentAccept(false), /\.docx/);
});

test("AGT-128 file sizes and truncation are surfaced as readable copy", () => {
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(2_048), "2 KB");
  assert.equal(formatFileSize(3 * 1024 * 1024), "3.0 MB");

  assert.equal(truncationNotice(undefined), null);
  assert.equal(truncationNotice([]), null);
  assert.match(truncationNotice(["att-20261213T060000-abcdef"]), /截断/);
});

test("AGT-128 a failed image thumbnail has visible Chinese fallback copy", () => {
  assert.match(ATTACHMENT_THUMB_FAILURE_LABEL, /失败/);
  assert.doesNotMatch(ATTACHMENT_THUMB_FAILURE_LABEL, /[A-Za-z]/);
});

test("AGT-128 current model prefers the conversation selection and never guesses capabilities", () => {
  const page = {
    defaultModelId: "text-only",
    models: [
      {
        modelId: "vision",
        name: "Vision",
        provider: "test",
        supportsVision: true,
        contextWindow: 32_768,
        maxOutputTokens: 4_096,
        enabled: true,
        default: false,
      },
      {
        modelId: "text-only",
        name: "Text only",
        provider: "test",
        supportsVision: false,
        contextWindow: 32_768,
        maxOutputTokens: 4_096,
        enabled: true,
        default: true,
      },
    ],
  };

  const explicit = currentModel({ modelId: "vision" }, page);
  assert.equal(explicit?.modelId, "vision");
  assert.equal(modelSupportsVision(explicit), true);
  assert.equal(modelLabel(explicit), "Vision");

  const fallback = currentModel({ modelId: null }, page);
  assert.equal(fallback?.modelId, "text-only");
  assert.equal(modelSupportsVision(fallback), false);

  // A persisted id missing from the server list (e.g. disabled model) resolves
  // to null so the UI disables vision instead of assuming it.
  assert.equal(currentModel({ modelId: "retired" }, page), null);
  assert.equal(modelSupportsVision(null), false);
  assert.equal(currentModel(null, null), null);
});
