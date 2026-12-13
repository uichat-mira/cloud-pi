/**
 * Governed workspace tools for conversation runs (AGT-131).
 *
 * These are the only way the model reaches the per-account workspace; there is
 * deliberately no shell or process-execution tool. The tools are bound to the
 * verified `accountId` at construction time, so no parameter can select another
 * account.
 *
 * Read, list and search are allowed by default. Write and overwrite require an
 * explicit approval policy: `{ autoApprove: true }` or an
 * `autoApproveMaxBytes` threshold, or an `approve()` callback. With no policy
 * configured, every write is refused with `approval_required`.
 */
import { Type } from "@earendil-works/pi-ai";
import { WORKSPACE_DEFAULTS } from "../workspace/store.mjs";

export const WORKSPACE_TOOL_NAMES = Object.freeze([
  "workspace_list",
  "workspace_read",
  "workspace_write",
  "workspace_search",
]);

export const WORKSPACE_APPROVAL_ERROR = "approval_required";

function failure(toolName, message, code) {
  return {
    isError: true,
    content: [{ type: "text", text: `${toolName}: ${message}` }],
    details: { error: code ?? `${toolName}_failed` },
  };
}

function success(text, details) {
  return { content: [{ type: "text", text }], details };
}

async function decideWriteApproval({ approval, accountId, path, bytes, overwrite, runId, signal }) {
  if (signal?.aborted) return { approved: false, reason: "write was aborted" };
  if (!approval) {
    return { approved: false, reason: "write requires approval and no auto-approve rule is configured" };
  }
  if (approval.autoApprove === true) return { approved: true };
  const threshold = Number(approval.autoApproveMaxBytes);
  if (Number.isFinite(threshold) && threshold > 0 && bytes <= threshold) return { approved: true };
  if (typeof approval.approve === "function") {
    let allowed = false;
    try {
      allowed = await approval.approve({ accountId, path, bytes, overwrite: overwrite === true, runId });
    } catch {
      allowed = false;
    }
    return allowed ? { approved: true } : { approved: false, reason: "write was not approved" };
  }
  return {
    approved: false,
    reason: `write requires approval; ${bytes} bytes exceed the auto-approve threshold of ${
      Number.isFinite(threshold) ? threshold : 0
    } bytes`,
  };
}

/**
 * @param {{ workspaceStore: object, accountId: string, runId?: string|null,
 *   approval?: object|null }} options
 * @returns {object[]} Pi ToolDefinitions
 */
export function createWorkspaceTools({ workspaceStore, accountId, runId = null, approval = null } = {}) {
  if (!workspaceStore || typeof workspaceStore.write !== "function") {
    throw new TypeError("createWorkspaceTools requires a workspace store");
  }
  if (typeof accountId !== "string" || accountId.length === 0) {
    throw new TypeError("createWorkspaceTools requires an accountId");
  }

  const listTool = {
    name: "workspace_list",
    label: "List workspace files",
    description:
      "List files and directories in the account's workspace. Paths are relative to the workspace root; " +
      "hidden files and anything outside the workspace are never shown.",
    promptSnippet: "List files in the user's workspace",
    parameters: Type.Object({
      path: Type.Optional(Type.String({ description: "Relative directory, default workspace root." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_DEFAULTS.maxListLimit })),
      cursor: Type.Optional(Type.String({ description: "Opaque cursor from a previous list result." })),
    }),
    async execute(_toolCallId, { path, limit, cursor } = {}, signal) {
      if (signal?.aborted) return failure("workspace_list", "aborted", "aborted");
      try {
        const result = await workspaceStore.list(accountId, { path, limit, cursor });
        const lines = result.entries.map((entry) =>
          entry.type === "directory" ? `dir  ${entry.path}/` : `file ${entry.path} (${entry.size} bytes)`,
        );
        let text = lines.length > 0 ? lines.join("\n") : `workspace directory is empty: ${result.path || "."}`;
        if (result.truncated) text += "\n[truncated: more entries are available]";
        return success(text, result);
      } catch (error) {
        return failure("workspace_list", error?.message ?? "could not list workspace", error?.code);
      }
    },
  };

  const readTool = {
    name: "workspace_read",
    label: "Read a workspace file",
    description:
      "Read a UTF-8 text file from the account's workspace. Only text extensions are allowed; " +
      "binary files and paths outside the workspace are refused.",
    promptSnippet: "Read a text file from the user's workspace",
    parameters: Type.Object({
      path: Type.String({ description: "Relative file path, e.g. notes/a.md" }),
    }),
    async execute(_toolCallId, { path } = {}, signal) {
      if (signal?.aborted) return failure("workspace_read", "aborted", "aborted");
      try {
        const result = await workspaceStore.read(accountId, { path });
        return {
          content: [{ type: "text", text: result.text }],
          details: { path: result.path, bytes: result.bytes, sha256: result.sha256 },
        };
      } catch (error) {
        return failure("workspace_read", error?.message ?? "could not read workspace file", error?.code);
      }
    },
  };

  const writeTool = {
    name: "workspace_write",
    label: "Write a workspace file",
    description:
      "Write a UTF-8 text file inside the account's workspace. Creating a new file is allowed after " +
      "tool approval; replacing an existing file additionally requires overwrite=true.",
    promptSnippet: "Write a text file in the user's workspace",
    parameters: Type.Object({
      path: Type.String({ description: "Relative file path, e.g. notes/a.md" }),
      content: Type.String({ description: "UTF-8 text to write." }),
      overwrite: Type.Optional(
        Type.Boolean({ description: "Must be true to replace an existing file." }),
      ),
    }),
    async execute(_toolCallId, { path, content, overwrite } = {}, signal) {
      if (signal?.aborted) return failure("workspace_write", "aborted", "aborted");
      const bytes = typeof content === "string" ? Buffer.byteLength(content, "utf8") : 0;
      const decision = await decideWriteApproval({
        approval,
        accountId,
        path,
        bytes,
        overwrite,
        runId,
        signal,
      });
      if (!decision.approved) {
        return failure("workspace_write", decision.reason, WORKSPACE_APPROVAL_ERROR);
      }
      try {
        const result = await workspaceStore.write(accountId, { path, content, overwrite, runId });
        const backupNote = result.backup ? " (previous content kept as a hidden backup)" : "";
        return success(`wrote ${result.path} (${result.bytes} bytes)${backupNote}`, result);
      } catch (error) {
        return failure("workspace_write", error?.message ?? "could not write workspace file", error?.code);
      }
    },
  };

  const searchTool = {
    name: "workspace_search",
    label: "Search workspace files",
    description:
      "Search the account's workspace by file-name glob and/or content keyword. " +
      "Only text files are searched; results and returned bytes are bounded.",
    promptSnippet: "Search file names or text in the user's workspace",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Case-insensitive content keyword." })),
      name: Type.Optional(Type.String({ description: "File-name glob, e.g. **/*.md" })),
      path: Type.Optional(Type.String({ description: "Relative directory to search, default root." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_DEFAULTS.maxSearchResults })),
    }),
    async execute(_toolCallId, { query, name, path, limit } = {}, signal) {
      if (signal?.aborted) return failure("workspace_search", "aborted", "aborted");
      try {
        const result = await workspaceStore.search(accountId, { query, name, path, limit });
        const lines = result.results.map((entry) => {
          const matchNote = entry.matches > 1 ? ` (${entry.matches} matches)` : "";
          const snippet = entry.snippet ? `\n  ${entry.snippet}` : "";
          return `${entry.path}${matchNote}${snippet}`;
        });
        let text = lines.length > 0 ? lines.join("\n") : "no matching workspace files";
        if (result.notice) text += `\n[${result.notice}]`;
        return success(text, result);
      } catch (error) {
        return failure("workspace_search", error?.message ?? "could not search workspace", error?.code);
      }
    },
  };

  return [listTool, readTool, writeTool, searchTool];
}
