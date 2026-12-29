import { useState } from "react";
import type { AttachmentKind, MessageAttachmentView } from "../api/types";
import { ATTACHMENT_THUMB_FAILURE_LABEL, formatFileSize } from "../lib/attachments";

export interface DisplayAttachment {
  kind: AttachmentKind;
  filename: string;
  size: number;
  previewUrl: string | null;
}

export function AttachmentThumb({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span
        className="attachment-thumb-failed"
        role="img"
        aria-label={`${alt}：${ATTACHMENT_THUMB_FAILURE_LABEL}`}
        title={ATTACHMENT_THUMB_FAILURE_LABEL}
      >
        {ATTACHMENT_THUMB_FAILURE_LABEL}
      </span>
    );
  }
  return <img className="attachment-thumb" src={src} alt={alt} onError={() => setFailed(true)} />;
}

export function AttachmentChips({ attachments }: { attachments: DisplayAttachment[] }) {
  if (attachments.length === 0) return null;
  return (
    <ul className="attachment-chips" aria-label="消息附件">
      {attachments.map((attachment, index) => (
        <li key={`${attachment.filename}-${index}`} className="attachment-chip">
          {attachment.kind === "image" && attachment.previewUrl ? (
            <a
              className="attachment-thumb-link"
              href={attachment.previewUrl}
              target="_blank"
              rel="noreferrer"
              title="查看图片"
            >
              <AttachmentThumb src={attachment.previewUrl} alt={attachment.filename} />
            </a>
          ) : (
            <span
              className="attachment-file-icon"
              aria-hidden="true"
              title={
                attachment.kind === "office"
                  ? "办公文档内容解析后发送给模型"
                  : "文本内容仅发送给模型，不在本地保留"
              }
            >
              文件
            </span>
          )}
          <span className="attachment-name" title={attachment.filename}>
            {attachment.filename}
          </span>
          <span className="muted small">{formatFileSize(attachment.size)}</span>
        </li>
      ))}
    </ul>
  );
}

export function MessageFiles({ attachments }: { attachments: MessageAttachmentView[] }) {
  if (attachments.length === 0) return null;
  return (
    <ul className="attachment-chips message-files" aria-label="可下载文件">
      {attachments.map((attachment, index) => {
        const filename = attachment.filename ?? attachment.attachmentId;
        return (
          <li key={`${attachment.attachmentId}-${index}`} className="attachment-chip">
            <a
              className="attachment-download"
              href={attachment.downloadUrl}
              download={filename}
              title={`下载 ${filename}`}
            >
              <span className="attachment-file-icon" aria-hidden="true">
                下载
              </span>
              <span className="attachment-name">{filename}</span>
              <span className="muted small">{formatFileSize(attachment.size)}</span>
            </a>
          </li>
        );
      })}
    </ul>
  );
}
