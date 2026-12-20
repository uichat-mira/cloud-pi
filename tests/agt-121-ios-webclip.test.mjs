/**
 * AGT-121: iOS Web Clip configuration profile.
 *
 * These tests defend the on-disk `.mobileconfig` contract without a live iOS
 * device: valid plist structure, fixed origin, required Web Clip keys, absence
 * of root-certificate payloads and absence of credential-bearing fields. Real
 * device install/open/uninstall remains explicit unverified evidence.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parsePlist } from "./helpers/plist.mjs";
import {
  detectWebClipPlatform,
  WEB_CLIP_DISPLAY_NAME,
  WEB_CLIP_DOWNLOAD_HREF,
  WEB_CLIP_FILE,
  WEB_CLIP_IDENTIFIER,
  WEB_CLIP_LABEL,
  WEB_CLIP_ORGANIZATION,
  WEB_CLIP_ORIGIN,
  webClipDownloadable,
} from "../web/src/lib/webclip.ts";

const FILE_URL = new URL(`../web/public/${WEB_CLIP_FILE}`, import.meta.url);
const XML = readFileSync(FILE_URL, "utf8");
const PROFILE = parsePlist(XML);

const FORBIDDEN_KEY =
  /token|password|passwd|secret|credential|cookie|authorization|account|username|api[_-]?key/i;
const FORBIDDEN_VALUE =
  /access[_-]?token|refresh[_-]?token|mcs_v1|mas_v1|bearer\s|password|passwd|secret|cookie|authorization|api[_-]?key/i;

function collectKeys(value, keys = []) {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, keys);
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      keys.push(key);
      collectKeys(entry, keys);
    }
  }
  return keys;
}

function collectStrings(value, strings = []) {
  if (typeof value === "string") strings.push(value);
  else if (Array.isArray(value)) for (const entry of value) collectStrings(entry, strings);
  else if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectStrings(entry, strings);
  }
  return strings;
}

test("AGT-121 profile is a removable Configuration plist with fixed metadata", () => {
  assert.equal(PROFILE.PayloadType, "Configuration");
  assert.equal(PROFILE.PayloadIdentifier, WEB_CLIP_IDENTIFIER);
  assert.equal(PROFILE.PayloadDisplayName, WEB_CLIP_DISPLAY_NAME);
  assert.equal(PROFILE.PayloadOrganization, WEB_CLIP_ORGANIZATION);
  assert.equal(PROFILE.IsRemovable, true);
  assert.equal(PROFILE.PayloadVersion, 1);
  assert.match(PROFILE.PayloadUUID, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(WEB_CLIP_FILE.endsWith(".mobileconfig"), true);
  assert.equal(WEB_CLIP_DOWNLOAD_HREF.endsWith(WEB_CLIP_FILE), true);
});

test("AGT-121 profile contains exactly one managed Web Clip with the fixed origin", () => {
  assert.ok(Array.isArray(PROFILE.PayloadContent));
  assert.equal(PROFILE.PayloadContent.length, 1);

  const [webClip] = PROFILE.PayloadContent;
  assert.equal(webClip.PayloadType, "com.apple.webClip.managed");
  assert.equal(webClip.Label, WEB_CLIP_LABEL);
  assert.equal(webClip.URL, WEB_CLIP_ORIGIN);
  assert.equal(webClip.URL, "https://pi.6260381.xyz/");
  assert.equal(webClip.IsRemovable, true);
  assert.equal(webClip.PayloadVersion, 1);
  assert.match(webClip.PayloadUUID, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test("AGT-121 Web Clip icon is an embedded PNG data payload", () => {
  const icon = PROFILE.PayloadContent[0].Icon;
  assert.equal(typeof icon, "string");
  assert.ok(icon.length > 0);
  const bytes = Buffer.from(icon, "base64");
  assert.deepEqual(bytes, readFileSync(new URL("../web/public/brand/icon.png", import.meta.url)));
  assert.equal(bytes.readUInt32BE(16), 180);
  assert.equal(bytes.readUInt32BE(20), 180);
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

test("AGT-121 profile URL carries no query, fragment, userinfo or request-derived data", () => {
  const url = new URL(PROFILE.PayloadContent[0].URL);
  assert.equal(url.origin, "https://pi.6260381.xyz");
  assert.equal(url.pathname, "/");
  assert.equal(url.search, "");
  assert.equal(url.hash, "");
  assert.equal(url.username, "");
  assert.equal(url.password, "");
});

test("AGT-121 profile has no root certificate payload and only expected payload types", () => {
  assert.equal(XML.includes("com.apple.security.root"), false);

  const payloadTypes = [PROFILE.PayloadType, ...PROFILE.PayloadContent.map((entry) => entry.PayloadType)];
  assert.deepEqual(payloadTypes, ["Configuration", "com.apple.webClip.managed"]);
});

test("AGT-121 profile contains no credential-like keys or values", () => {
  for (const key of collectKeys(PROFILE)) {
    assert.doesNotMatch(key, FORBIDDEN_KEY, `forbidden key: ${key}`);
  }
  for (const value of collectStrings(PROFILE)) {
    assert.doesNotMatch(value, FORBIDDEN_VALUE, `forbidden value: ${value}`);
  }
});

test("AGT-121 footer offers the download only on iOS/iPadOS", () => {
  const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
  const ipad = "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
  const ipadDesktopUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

  assert.equal(detectWebClipPlatform(iphone), "ios");
  assert.equal(detectWebClipPlatform(ipad), "ios");
  assert.equal(detectWebClipPlatform(ipadDesktopUA), "ios");
  assert.equal(webClipDownloadable(iphone), true);

  for (const other of [
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36",
    "",
  ]) {
    assert.equal(detectWebClipPlatform(other), "other");
    assert.equal(webClipDownloadable(other), false);
  }
});
