/**
 * Per-account workspace filesystem (AGT-131).
 *
 * Layout:
 *
 *   <STATE_DIR>/workspaces/<accountId>/…            workspace files
 *   <STATE_DIR>/workspace-audit/<accountId>/audit.jsonl
 *
 * The workspace root is the security boundary. Every path is normalized and
 * resolved beneath the owning account directory; absolute paths, `..`, hidden
 * segments and symbolic links are refused. The audit log lives outside the
 * workspace root so it can never be listed, read or searched by the model.
 *
 * This store guarantees the path/quota/audit invariants even if a caller
 * bypasses the governed tools in `src/conversation/workspace-tools.mjs`.
 */
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ASK_STATE_ENV, isValidAccountId } from "../ask/store.mjs";
import { atomicWriteFile } from "../fs/atomic.mjs";

export const WORKSPACE_TEXT_EXTENSIONS = Object.freeze([".md", ".txt", ".json", ".yaml", ".yml", ".csv"]);

export const WORKSPACE_DEFAULTS = Object.freeze({
  stateDir: ".work/cloud-agent",
  /** Visible workspace content only; hidden backups are internal. */
  maxTotalBytes: 16 * 1024 * 1024,
  maxFiles: 1_000,
  maxReadBytes: 256 * 1024,
  maxWriteBytes: 256 * 1024,
  defaultListLimit: 50,
  maxListLimit: 200,
  defaultSearchResults: 20,
  maxSearchResults: 50,
  maxSearchResultBytes: 64 * 1024,
  maxSearchFiles: 5_000,
  maxSearchFileBytes: 256 * 1024,
  maxSnippetChars: 200,
  maxPathChars: 1_024,
  maxQueryChars: 256,
});

export const WORKSPACE_ERROR = Object.freeze({
  INVALID_ACCOUNT_ID: "invalid_account_id",
  INVALID_ARGUMENT: "invalid_argument",
  INVALID_PATH: "invalid_path",
  PATH_ESCAPE: "path_escape",
  SYMLINK_REJECTED: "symlink_rejected",
  NOT_FOUND: "not_found",
  NOT_A_FILE: "not_a_file",
  NOT_A_DIRECTORY: "not_a_directory",
  UNSUPPORTED_TYPE: "unsupported_type",
  BINARY_FILE: "binary_file",
  TOO_LARGE: "too_large",
  CONFLICT: "conflict",
  QUOTA_EXCEEDED: "quota_exceeded",
  AUDIT_FAILED: "audit_failed",
});

export class WorkspaceError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const TEXT_EXTENSIONS = new Set(WORKSPACE_TEXT_EXTENSIONS);

function fail(code, message) {
  throw new WorkspaceError(code, message);
}

function isTextPath(relativePath) {
  return TEXT_EXTENSIONS.has(extname(relativePath).toLowerCase());
}

function allowedExtensionsLabel() {
  return WORKSPACE_TEXT_EXTENSIONS.join(", ");
}

/** Resolve the workspace and audit roots from explicit options, env or default. */
export function resolveWorkspaceRoots({ stateDir, env = process.env } = {}) {
  let base;
  if (typeof stateDir === "string" && stateDir.trim()) base = stateDir.trim();
  else if (typeof env?.[ASK_STATE_ENV] === "string" && env[ASK_STATE_ENV].trim()) {
    base = env[ASK_STATE_ENV].trim();
  } else base = WORKSPACE_DEFAULTS.stateDir;
  return {
    workspacesRoot: resolve(base, "workspaces"),
    auditRoot: resolve(base, "workspace-audit"),
  };
}

function safeJoin(root, ...segments) {
  const base = resolve(root);
  const target = resolve(base, ...segments);
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (target !== base && !target.startsWith(prefix)) {
    fail(WORKSPACE_ERROR.PATH_ESCAPE, "path must stay inside the account workspace");
  }
  return target;
}

/**
 * Normalize a model-supplied relative path.
 *
 * Hidden segments are refused as well as traversal: the store keeps backups in
 * a hidden directory, and a hidden path would let the model reach internal
 * artifacts. An empty path is only valid for list/search roots.
 */
function normalizeRelativePath(raw, { allowEmpty, maxPathChars } = {}) {
  if (raw === undefined || raw === null) raw = "";
  if (typeof raw !== "string") fail(WORKSPACE_ERROR.INVALID_PATH, "path must be a string");
  if (raw.length > maxPathChars) {
    fail(WORKSPACE_ERROR.INVALID_PATH, `path must not exceed ${maxPathChars} characters`);
  }
  if (raw.includes("\0")) fail(WORKSPACE_ERROR.INVALID_PATH, "path contains a NUL byte");
  if (raw.includes("\\")) fail(WORKSPACE_ERROR.INVALID_PATH, "path must use '/' separators");
  if (isAbsolute(raw)) fail(WORKSPACE_ERROR.INVALID_PATH, "absolute paths are not allowed");

  const segments = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") fail(WORKSPACE_ERROR.PATH_ESCAPE, "path must not contain '..'");
    if (part.startsWith(".")) fail(WORKSPACE_ERROR.INVALID_PATH, "hidden paths are not allowed");
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(part)) fail(WORKSPACE_ERROR.INVALID_PATH, "path contains control characters");
    if (part.length > 255) fail(WORKSPACE_ERROR.INVALID_PATH, "path segment is too long");
    segments.push(part);
  }
  if (!allowEmpty && segments.length === 0) fail(WORKSPACE_ERROR.INVALID_PATH, "path is required");
  return segments.join("/");
}

function normalizeLimit(raw, fallback, max) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    fail(WORKSPACE_ERROR.INVALID_ARGUMENT, "limit must be a positive integer");
  }
  return Math.min(value, max);
}

function encodeCursor(after) {
  return Buffer.from(JSON.stringify({ after }), "utf8").toString("base64url");
}

function decodeCursor(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    fail(WORKSPACE_ERROR.INVALID_ARGUMENT, "cursor is invalid");
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!parsed || typeof parsed.after !== "string" || parsed.after.length === 0) throw new Error("bad cursor");
    return parsed.after;
  } catch {
    fail(WORKSPACE_ERROR.INVALID_ARGUMENT, "cursor is invalid");
  }
}

/** Reject any symbolic link on the path from `root` to `absolute`. */
async function assertNoSymlink(root, absolute, { allowMissingFinal = false } = {}) {
  const rel = relative(root, absolute);
  if (rel === "") return;
  if (rel.startsWith("..") || isAbsolute(rel)) {
    fail(WORKSPACE_ERROR.PATH_ESCAPE, "path must stay inside the account workspace");
  }
  const parts = rel.split(sep).filter(Boolean);
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (allowMissingFinal) return;
        fail(WORKSPACE_ERROR.NOT_FOUND, "file not found");
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      fail(WORKSPACE_ERROR.SYMLINK_REJECTED, "symbolic links are not allowed in the workspace");
    }
    if (index < parts.length - 1 && !info.isDirectory()) {
      fail(WORKSPACE_ERROR.NOT_A_DIRECTORY, "a path component is not a directory");
    }
  }
}

/** Create a directory chain beneath `root` without ever following a symlink. */
async function ensureDirectoryChain(root, target) {
  const rel = relative(root, target);
  if (rel === "") return;
  if (rel.startsWith("..") || isAbsolute(rel)) {
    fail(WORKSPACE_ERROR.PATH_ESCAPE, "path must stay inside the account workspace");
  }
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await mkdir(current, { mode: 0o700 });
      info = await lstat(current);
    }
    if (info.isSymbolicLink()) {
      fail(WORKSPACE_ERROR.SYMLINK_REJECTED, "symbolic links are not allowed in the workspace");
    }
    if (!info.isDirectory()) {
      fail(WORKSPACE_ERROR.NOT_A_DIRECTORY, "a path component is not a directory");
    }
  }
}

function globToRegExp(glob) {
  let source = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*") {
      if (glob[index + 1] === "*") {
        index += 1;
        if (glob[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

function buildGlobMatcher(glob) {
  const pattern = globToRegExp(glob);
  const hasSlash = glob.includes("/");
  return (relativePath, baseName) => pattern.test(hasSlash ? relativePath : baseName);
}

function snippetAround(text, index, queryLength, maxChars) {
  const room = Math.max(0, maxChars - queryLength);
  const start = Math.max(0, index - Math.floor(room / 2));
  const end = Math.min(text.length, start + maxChars);
  let snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < text.length) snippet = `${snippet}…`;
  return snippet;
}

function trimUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8");
    if (used + size > maxBytes) break;
    out += char;
    used += size;
  }
  return out;
}

/**
 * @param {object} options
 * @param {string} [options.stateDir]
 * @param {Record<string,string>} [options.env]
 * @param {() => Date} [options.now]
 * @param {number} [options.maxTotalBytes]
 * @param {number} [options.maxFiles]
 * @param {number} [options.maxReadBytes]
 * @param {number} [options.maxWriteBytes]
 */
export function createWorkspaceStore({
  stateDir,
  env = process.env,
  now = () => new Date(),
  maxTotalBytes = WORKSPACE_DEFAULTS.maxTotalBytes,
  maxFiles = WORKSPACE_DEFAULTS.maxFiles,
  maxReadBytes = WORKSPACE_DEFAULTS.maxReadBytes,
  maxWriteBytes = WORKSPACE_DEFAULTS.maxWriteBytes,
  defaultListLimit = WORKSPACE_DEFAULTS.defaultListLimit,
  maxListLimit = WORKSPACE_DEFAULTS.maxListLimit,
  defaultSearchResults = WORKSPACE_DEFAULTS.defaultSearchResults,
  maxSearchResults = WORKSPACE_DEFAULTS.maxSearchResults,
  maxSearchResultBytes = WORKSPACE_DEFAULTS.maxSearchResultBytes,
  maxSearchFiles = WORKSPACE_DEFAULTS.maxSearchFiles,
  maxSearchFileBytes = WORKSPACE_DEFAULTS.maxSearchFileBytes,
  maxSnippetChars = WORKSPACE_DEFAULTS.maxSnippetChars,
} = {}) {
  const { workspacesRoot, auditRoot } = resolveWorkspaceRoots({ stateDir, env });
  const clock = typeof now === "function" ? now : () => new Date(now);
  const mutexes = new Map();

  function lockFor(key) {
    let mutex = mutexes.get(key);
    if (!mutex) {
      let tail = Promise.resolve();
      mutex = {
        run(task) {
          const result = tail.then(task, task);
          tail = result.then(
            () => {},
            () => {},
          );
          return result;
        },
      };
      mutexes.set(key, mutex);
    }
    return mutex;
  }

  function withAccountLock(accountId, task) {
    return lockFor(accountId).run(task);
  }

  function accountDir(accountId) {
    if (!isValidAccountId(accountId)) {
      fail(WORKSPACE_ERROR.INVALID_ACCOUNT_ID, "accountId must be one safe path segment");
    }
    return safeJoin(workspacesRoot, accountId);
  }

  async function ensureAccountDir(accountId) {
    const dir = accountDir(accountId);
    await mkdir(workspacesRoot, { recursive: true, mode: 0o700 });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (info.isSymbolicLink()) {
      fail(WORKSPACE_ERROR.SYMLINK_REJECTED, "the account workspace must not be a symbolic link");
    }
    if (!info.isDirectory()) {
      fail(WORKSPACE_ERROR.NOT_A_DIRECTORY, "the account workspace is not a directory");
    }
    return dir;
  }

  function backupPath(root, relativePath) {
    return safeJoin(root, ".backup", ...relativePath.split("/"));
  }

  /** Count visible (non-hidden) regular files and bytes for quota enforcement. */
  async function measureUsage(root) {
    let files = 0;
    let bytes = 0;
    async function visit(dir) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
        throw error;
      }
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        if (entry.isSymbolicLink()) continue;
        const absolute = join(dir, entry.name);
        if (entry.isDirectory()) {
          await visit(absolute);
        } else if (entry.isFile()) {
          const info = await lstat(absolute);
          if (info.isFile()) {
            files += 1;
            bytes += info.size;
          }
        }
      }
    }
    await visit(root);
    return { files, bytes };
  }

  async function appendAudit(record) {
    const { accountId } = record;
    if (!isValidAccountId(accountId)) {
      fail(WORKSPACE_ERROR.INVALID_ACCOUNT_ID, "accountId must be one safe path segment");
    }
    const dir = safeJoin(auditRoot, accountId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(safeJoin(dir, "audit.jsonl"), `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  async function readAudit(accountId) {
    if (!isValidAccountId(accountId)) {
      fail(WORKSPACE_ERROR.INVALID_ACCOUNT_ID, "accountId must be one safe path segment");
    }
    const file = safeJoin(auditRoot, accountId, "audit.jsonl");
    let raw;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
      throw error;
    }
    const records = [];
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        // A partial final line must not hide earlier valid audit records.
      }
    }
    return records;
  }

  async function list(accountId, { path, limit, cursor } = {}) {
    const rel = normalizeRelativePath(path, { allowEmpty: true, maxPathChars: WORKSPACE_DEFAULTS.maxPathChars });
    const pageSize = normalizeLimit(limit, defaultListLimit, maxListLimit);
    const dir = await ensureAccountDir(accountId);
    const absolute = safeJoin(dir, rel);
    await assertNoSymlink(dir, absolute, { allowMissingFinal: true });

    let info;
    try {
      info = await lstat(absolute);
    } catch (error) {
      if (error?.code === "ENOENT") return { path: rel, entries: [], nextCursor: null, truncated: false };
      throw error;
    }
    if (info.isSymbolicLink()) {
      fail(WORKSPACE_ERROR.SYMLINK_REJECTED, "symbolic links are not allowed in the workspace");
    }
    if (!info.isDirectory()) fail(WORKSPACE_ERROR.NOT_A_DIRECTORY, "path is not a directory");

    let rawEntries;
    try {
      rawEntries = await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        return { path: rel, entries: [], nextCursor: null, truncated: false };
      }
      throw error;
    }

    const items = [];
    for (const entry of rawEntries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isSymbolicLink()) continue;
      const type = entry.isDirectory() ? "directory" : entry.isFile() ? "file" : null;
      if (!type) continue;
      let size = null;
      if (type === "file") {
        try {
          size = (await lstat(join(absolute, entry.name))).size;
        } catch {
          continue;
        }
      }
      items.push({
        name: entry.name,
        path: rel ? `${rel}/${entry.name}` : entry.name,
        type,
        size,
      });
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    let start = 0;
    if (cursor !== undefined && cursor !== null && cursor !== "") {
      const after = decodeCursor(cursor);
      start = items.findIndex((item) => item.name > after);
      if (start === -1) start = items.length;
    }
    const entries = items.slice(start, start + pageSize);
    const hasMore = start + entries.length < items.length;
    return {
      path: rel,
      entries,
      nextCursor: hasMore && entries.length > 0 ? encodeCursor(entries.at(-1).name) : null,
      truncated: hasMore,
      total: items.length,
    };
  }

  async function read(accountId, { path } = {}) {
    const rel = normalizeRelativePath(path, { allowEmpty: false, maxPathChars: WORKSPACE_DEFAULTS.maxPathChars });
    if (!isTextPath(rel)) {
      fail(WORKSPACE_ERROR.UNSUPPORTED_TYPE, `unsupported file type; allowed: ${allowedExtensionsLabel()}`);
    }
    const dir = await ensureAccountDir(accountId);
    const absolute = safeJoin(dir, rel);
    await assertNoSymlink(dir, absolute);

    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      fail(WORKSPACE_ERROR.SYMLINK_REJECTED, "symbolic links are not allowed in the workspace");
    }
    if (!info.isFile()) fail(WORKSPACE_ERROR.NOT_A_FILE, "path is not a regular file");
    if (info.size > maxReadBytes) {
      fail(WORKSPACE_ERROR.TOO_LARGE, `file is larger than ${maxReadBytes} bytes`);
    }

    const buffer = await readFile(absolute);
    if (buffer.includes(0)) fail(WORKSPACE_ERROR.BINARY_FILE, "file does not look like UTF-8 text");
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      fail(WORKSPACE_ERROR.BINARY_FILE, "file does not look like UTF-8 text");
    }
    return {
      path: rel,
      text: text.replace(/^\uFEFF/, ""),
      bytes: buffer.byteLength,
      sha256: createHash("sha256").update(buffer).digest("hex"),
    };
  }

  async function write(accountId, { path, content, overwrite = false, runId = null } = {}) {
    const rel = normalizeRelativePath(path, { allowEmpty: false, maxPathChars: WORKSPACE_DEFAULTS.maxPathChars });
    if (!isTextPath(rel)) {
      fail(WORKSPACE_ERROR.UNSUPPORTED_TYPE, `unsupported file type; allowed: ${allowedExtensionsLabel()}`);
    }
    if (typeof content !== "string") fail(WORKSPACE_ERROR.INVALID_ARGUMENT, "content must be a string");
    if (overwrite !== undefined && typeof overwrite !== "boolean") {
      fail(WORKSPACE_ERROR.INVALID_ARGUMENT, "overwrite must be a boolean");
    }
    const data = Buffer.from(content, "utf8");
    if (data.length > maxWriteBytes) {
      fail(WORKSPACE_ERROR.TOO_LARGE, `content must not exceed ${maxWriteBytes} bytes`);
    }

    const dir = await ensureAccountDir(accountId);
    const absolute = safeJoin(dir, rel);

    return withAccountLock(accountId, async () => {
      await assertNoSymlink(dir, absolute, { allowMissingFinal: true });

      let existing = null;
      try {
        existing = await lstat(absolute);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (existing) {
        if (existing.isSymbolicLink()) {
          fail(WORKSPACE_ERROR.SYMLINK_REJECTED, "symbolic links are not allowed in the workspace");
        }
        if (!existing.isFile()) fail(WORKSPACE_ERROR.NOT_A_FILE, "path is not a regular file");
        if (overwrite !== true) {
          fail(WORKSPACE_ERROR.CONFLICT, `file already exists: ${rel}; pass overwrite=true to replace it`);
        }
      }

      const usage = await measureUsage(dir);
      const oldBytes = existing ? existing.size : 0;
      const oldFiles = existing ? 1 : 0;
      const projectedBytes = usage.bytes - oldBytes + data.length;
      const projectedFiles = usage.files - oldFiles + 1;
      if (projectedBytes > maxTotalBytes) {
        fail(
          WORKSPACE_ERROR.QUOTA_EXCEEDED,
          `workspace byte quota exceeded: ${projectedBytes} bytes requested, limit is ${maxTotalBytes} bytes`,
        );
      }
      if (projectedFiles > maxFiles) {
        fail(
          WORKSPACE_ERROR.QUOTA_EXCEEDED,
          `workspace file quota exceeded: ${projectedFiles} files requested, limit is ${maxFiles} files`,
        );
      }

      await ensureDirectoryChain(dir, dirname(absolute));
      await assertNoSymlink(dir, absolute, { allowMissingFinal: true });

      let previous = null;
      if (existing) {
        previous = await readFile(absolute);
        const backup = backupPath(dir, rel);
        await ensureDirectoryChain(dir, dirname(backup));
        await atomicWriteFile(backup, previous, { mode: 0o600 });
      }

      await atomicWriteFile(absolute, data, { mode: 0o600 });

      try {
        await appendAudit({
          at: clock().toISOString(),
          accountId,
          action: existing ? "overwrite" : "write",
          path: rel,
          bytes: data.length,
          runId: runId ?? null,
        });
      } catch (error) {
        if (previous !== null) await atomicWriteFile(absolute, previous, { mode: 0o600 }).catch(() => {});
        else await rm(absolute, { force: true }).catch(() => {});
        throw new WorkspaceError(WORKSPACE_ERROR.AUDIT_FAILED, "workspace write could not be audited");
      }

      return {
        path: rel,
        bytes: data.length,
        overwritten: Boolean(existing),
        backup: existing ? `.backup/${rel}` : null,
        usage: { bytes: projectedBytes, files: projectedFiles },
      };
    });
  }

  async function search(accountId, { query, name, path, limit } = {}) {
    const relRoot = normalizeRelativePath(path, { allowEmpty: true, maxPathChars: WORKSPACE_DEFAULTS.maxPathChars });
    const hasQuery = typeof query === "string" && query.length > 0;
    const hasName = typeof name === "string" && name.length > 0;
    if (query !== undefined && query !== null && typeof query !== "string") {
      fail(WORKSPACE_ERROR.INVALID_ARGUMENT, "query must be a string");
    }
    if (name !== undefined && name !== null && typeof name !== "string") {
      fail(WORKSPACE_ERROR.INVALID_ARGUMENT, "name must be a string");
    }
    if (!hasQuery && !hasName) {
      fail(WORKSPACE_ERROR.INVALID_ARGUMENT, "search requires a name glob or a content query");
    }
    if (query && query.length > WORKSPACE_DEFAULTS.maxQueryChars) {
      fail(WORKSPACE_ERROR.INVALID_ARGUMENT, `query must not exceed ${WORKSPACE_DEFAULTS.maxQueryChars} characters`);
    }
    if (name && name.length > WORKSPACE_DEFAULTS.maxQueryChars) {
      fail(WORKSPACE_ERROR.INVALID_ARGUMENT, `name must not exceed ${WORKSPACE_DEFAULTS.maxQueryChars} characters`);
    }

    const resultLimit = normalizeLimit(limit, defaultSearchResults, maxSearchResults);
    const dir = await ensureAccountDir(accountId);
    const absoluteRoot = safeJoin(dir, relRoot);
    await assertNoSymlink(dir, absoluteRoot, { allowMissingFinal: true });

    let rootInfo;
    try {
      rootInfo = await lstat(absoluteRoot);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { results: [], truncated: false, notice: null, scanned: 0, bytes: 0 };
      }
      throw error;
    }
    if (rootInfo.isSymbolicLink()) {
      fail(WORKSPACE_ERROR.SYMLINK_REJECTED, "symbolic links are not allowed in the workspace");
    }
    if (!rootInfo.isDirectory()) fail(WORKSPACE_ERROR.NOT_A_DIRECTORY, "path is not a directory");

    const matcher = hasName ? buildGlobMatcher(name) : null;
    const needle = hasQuery ? query.toLowerCase() : null;
    const results = [];
    let resultBytes = 0;
    let truncated = false;
    let truncationReason = null;
    let scanned = 0;
    const queue = [{ absolute: absoluteRoot, relativePath: relRoot }];

    outer: while (queue.length > 0) {
      const current = queue.shift();
      let rawEntries;
      try {
        rawEntries = await readdir(current.absolute, { withFileTypes: true });
      } catch {
        continue;
      }
      rawEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const entry of rawEntries) {
        if (entry.name.startsWith(".")) continue;
        if (entry.isSymbolicLink()) continue;
        const childAbsolute = join(current.absolute, entry.name);
        const childRelative = current.relativePath
          ? `${current.relativePath}/${entry.name}`
          : entry.name;

        if (entry.isDirectory()) {
          queue.push({ absolute: childAbsolute, relativePath: childRelative });
          continue;
        }
        if (!entry.isFile()) continue;
        if (scanned >= maxSearchFiles) {
          truncated = true;
          truncationReason = "file_scan_limit";
          break outer;
        }
        scanned += 1;

        let size;
        try {
          size = (await lstat(childAbsolute)).size;
        } catch {
          continue;
        }

        const nameMatched = matcher ? matcher(childRelative, entry.name) : false;
        let matches = 0;
        let snippet = null;
        let fileTruncated = false;

        if (hasQuery) {
          if (!isTextPath(childRelative)) {
            if (!nameMatched) continue;
            // A name-only match cannot satisfy a content query.
            if (hasName) continue;
          } else {
            let buffer;
            try {
              buffer = await readFile(childAbsolute);
            } catch {
              continue;
            }
            if (buffer.length > maxSearchFileBytes) {
              buffer = buffer.subarray(0, maxSearchFileBytes);
              fileTruncated = true;
            }
            if (!buffer.includes(0)) {
              const text = buffer.toString("utf8");
              const lower = text.toLowerCase();
              let index = lower.indexOf(needle);
              while (index !== -1) {
                matches += 1;
                if (snippet === null) {
                  snippet = snippetAround(text, index, needle.length, maxSnippetChars);
                }
                index = lower.indexOf(needle, index + needle.length);
              }
            }
          }
          // When both a glob and a query are supplied, require both to match.
          if (hasName && (!nameMatched || matches === 0)) continue;
          if (!hasName && matches === 0) continue;
        } else if (!nameMatched) {
          continue;
        }

        if (results.length >= resultLimit) {
          truncated = true;
          truncationReason = "result_limit";
          break outer;
        }

        const entryResult = {
          path: childRelative,
          size,
          ...(matches > 0 ? { matches } : {}),
          ...(snippet !== null ? { snippet } : {}),
          ...(fileTruncated ? { truncated: true } : {}),
        };
        const pathBytes = Buffer.byteLength(entryResult.path, "utf8");
        const overhead = 4 + (entryResult.matches ? 8 : 0) + (fileTruncated ? 16 : 0);
        if (resultBytes + pathBytes + overhead > maxSearchResultBytes) {
          truncated = true;
          truncationReason = "byte_limit";
          break outer;
        }
        if (snippet !== null) {
          const remaining = maxSearchResultBytes - resultBytes - pathBytes - overhead;
          if (Buffer.byteLength(snippet, "utf8") > remaining) {
            entryResult.snippet = trimUtf8(snippet, Math.max(0, remaining));
            entryResult.truncated = true;
          }
        }
        const entryBytes =
          pathBytes + overhead + (entryResult.snippet ? Buffer.byteLength(entryResult.snippet, "utf8") : 0);
        results.push(entryResult);
        resultBytes += entryBytes;
      }
    }

    return {
      results,
      truncated,
      notice: truncated
        ? `search results were truncated (${truncationReason}); showing ${results.length} result(s)`
        : null,
      scanned,
      bytes: resultBytes,
    };
  }

  return {
    workspacesRoot,
    auditRoot,
    now: clock,
    list,
    read,
    write,
    search,
    readAudit,
  };
}
