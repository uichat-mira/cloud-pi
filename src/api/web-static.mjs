/**
 * Same-origin static serving for the built Web client (AGT-122).
 *
 * The Vite build (`web/dist`) is copied into the image and served by the owner
 * gateway so the browser, `/v1/*` API and OAuth routes share one origin. HTML
 * is never cached, content-hashed assets are immutable, and every resolved path
 * is confined to the build root.
 */
import { readFileSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

import { WEB_CONTENT_SECURITY_POLICY } from "./web-policy.mjs";

// Extensions that are served as files. A missing path with one of these is a
// genuine 404 rather than an SPA route, so a missing bundle cannot masquerade
// as the app shell.
const STATIC_EXTENSIONS = new Set([
  ".js", ".mjs", ".css", ".map", ".json", ".txt", ".xml", ".plist",
  ".mobileconfig", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp",
  ".avif", ".woff", ".woff2", ".ttf", ".otf", ".wasm", ".html",
]);

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".plist": "application/xml; charset=utf-8",
  ".mobileconfig": "application/x-apple-aspen-config",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
});

// Vite emits content-hashed bundles under `/assets/`; they can be cached for a
// year because a changed file always gets a new name.
const HASHED_ASSET_CACHE = "public, max-age=31536000, immutable";
const HTML_CACHE = "no-store";
const ENCODED_TRAVERSAL = /%2f|%5c|%2e|%25/i;

function send(res, status, headers, body, method) {
  res.writeHead(status, { ...headers, "content-length": body.length });
  if (method === "HEAD") res.end();
  else res.end(body);
}

function htmlHeaders() {
  return {
    "content-type": MIME_TYPES[".html"],
    "cache-control": HTML_CACHE,
    "content-security-policy": WEB_CONTENT_SECURITY_POLICY,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  };
}

function notFound(res, method) {
  send(res, 404, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  }, Buffer.from(JSON.stringify({ error: "not_found" })), method);
}

function isHashedAsset(pathname) {
  return pathname.startsWith("/assets/");
}

function hasStaticExtension(pathname) {
  return STATIC_EXTENSIONS.has(extname(pathname).toLowerCase());
}

/**
 * Confine a request path to the build root. `URL` already normalizes `..`, and
 * encoded separators are rejected up front, but the resolved prefix check is
 * the authoritative guard against an escape.
 */
function resolveWithinRoot(root, pathname) {
  if (ENCODED_TRAVERSAL.test(pathname) || pathname.includes("\\") || pathname.includes("\0")) {
    return null;
  }
  const target = resolve(root, pathname.replace(/^\/+/, ""));
  if (target !== root && !target.startsWith(root + sep)) return null;
  return target;
}

export function createWebStaticService({ root } = {}) {
  if (typeof root !== "string" || root.length === 0) throw new TypeError("web static root required");
  let resolvedRoot;
  let indexBody;
  try {
    resolvedRoot = realpathSync(root);
    indexBody = readFileSync(resolve(resolvedRoot, "index.html"));
  } catch {
    throw new Error(`web static root is missing a readable index.html: ${root}`);
  }

  async function serve(req, res) {
    const method = req.method ?? "";
    if (method !== "GET" && method !== "HEAD") return false;
    let pathname;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      notFound(res, method);
      return true;
    }

    const target = resolveWithinRoot(resolvedRoot, pathname);
    if (target === null) {
      notFound(res, method);
      return true;
    }

    let info = null;
    try {
      info = await stat(target); // NOSONAR path traversal: target is confined by resolveWithinRoot() before use
    } catch {
      info = null;
    }

    if (info?.isFile()) {
      // Target came from resolveWithinRoot(), which rejects encoded separators
      // and verifies the resolved prefix is inside the real build root; only an
      // existing file below that root is read.
      const body = await readFile(target); // NOSONAR path traversal: confined to the real build root above
      const type = MIME_TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
      const headers = {
        "content-type": type,
        "cache-control": isHashedAsset(pathname) ? HASHED_ASSET_CACHE : "no-store",
        "x-content-type-options": "nosniff",
      };
      if (extname(target).toLowerCase() === ".html") Object.assign(headers, htmlHeaders());
      send(res, 200, headers, body, method);
      return true;
    }

    // A missing file-shaped path is a 404, not the app shell. Everything else
    // is a client-side route that must render the same HTML entry point.
    if (isHashedAsset(pathname) || hasStaticExtension(pathname)) {
      notFound(res, method);
      return true;
    }
    send(res, 200, htmlHeaders(), indexBody, method);
    return true;
  }

  return { serve };
}
