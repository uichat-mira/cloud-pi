import { IconChevronRight, IconDownload } from "./Icons";
import { detectWebClipPlatform, WEB_CLIP_DOWNLOAD_HREF, WEB_CLIP_FILE } from "../lib/webclip";

export function WebClipButton() {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const isIOS = detectWebClipPlatform(userAgent) === "ios";
  return (
    <a
      className="button secondary small"
      href={WEB_CLIP_DOWNLOAD_HREF}
      download={WEB_CLIP_FILE}
      title={
        isIOS
          ? "下载 iOS 描述文件（.mobileconfig）"
          : "仅 iOS 可安装 Web Clip；其他平台请直接收藏本页"
      }
    >
      iOS 描述文件下载
    </a>
  );
}

export function WebClipLinkRow() {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const isIOS = detectWebClipPlatform(userAgent) === "ios";
  return (
    <a
      className="me-row"
      href={WEB_CLIP_DOWNLOAD_HREF}
      download={WEB_CLIP_FILE}
      title={
        isIOS
          ? "下载 iOS 描述文件（.mobileconfig）"
          : "仅 iOS 可安装 Web Clip；其他平台请直接收藏本页"
      }
    >
      <span className="me-row-icon" aria-hidden="true">
        <IconDownload />
      </span>
      <span className="me-row-body">
        <span>iOS 描述文件</span>
        <span className="me-row-sub">安装到 iPhone，自动创建主屏图标</span>
      </span>
      <span className="me-row-chevron" aria-hidden="true">
        <IconChevronRight />
      </span>
    </a>
  );
}
