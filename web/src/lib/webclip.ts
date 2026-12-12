// iOS Web Clip configuration profile constants.
//
// The profile is a static asset in `web/public/`. It only sets the home-screen
// icon/URL; it carries no credentials and must never be built from request
// input. These values are shared with the validation test so the UI, the file
// on disk and the documented contract cannot drift independently.

export const WEB_CLIP_FILE = "cloud-pi-webclip.mobileconfig";
export const WEB_CLIP_DOWNLOAD_HREF = `/${WEB_CLIP_FILE}`;

// Fixed public origin; the Web Clip payload URL must match this exactly.
export const WEB_CLIP_ORIGIN = "https://pi.6260381.xyz/";
export const WEB_CLIP_LABEL = "云 Pi";

export const WEB_CLIP_IDENTIFIER = "xyz.6260381.pi.webclip";
export const WEB_CLIP_DISPLAY_NAME = "云 Pi 主屏入口";
export const WEB_CLIP_ORGANIZATION = "Mira";

export type WebClipPlatform = "ios" | "other";

// iOS/iPadOS only. iPadOS 13+ defaults to a desktop-class UA that still reports
// "Mobile", so treat Macintosh + Mobile as iPadOS rather than as macOS.
export function detectWebClipPlatform(userAgent: string): WebClipPlatform {
  const ua = userAgent || "";
  if (/iPad|iPhone|iPod/i.test(ua)) return "ios";
  if (/Macintosh/i.test(ua) && /Mobile/i.test(ua)) return "ios";
  return "other";
}

export function webClipDownloadable(userAgent: string): boolean {
  return detectWebClipPlatform(userAgent) === "ios";
}
