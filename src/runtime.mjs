/**
 * Cloud Pi Agent runtime: one real Pi SDK session per run, on a configured live model.
 *
 * The public surface is deliberately small so AGT-028 (research tools) can reuse
 * it without copying session assembly:
 *
 *   const runtime = await createAgentRuntime({ allowedTools, extensionFactories });
 *   const result = await runtime.run("prompt");
 *   runtime.dispose();
 *
 * Failures of the model, the network or a tool are returned as a classified run
 * record, not thrown; only invalid construction arguments throw.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { classifyError, RuntimeError, TOOL_BUDGET_EXHAUSTED_MESSAGE } from "./errors.mjs";
import { CONFIG_KEYS, describeConfig, loadConfig, normalizeConfig, redactSecrets } from "./config.mjs";
import { createModelRuntime } from "./provider.mjs";
import { redactOpaqueHandles } from "./redaction.mjs";
import { summarizeToolResult, summarizeToolStart } from "./tool-observation.mjs";

const RESULT_PREVIEW_CHARS = 2_000;
/** Enough to see which parameters a tool was called with, without whole documents. */
const INPUT_PREVIEW_CHARS = 400;

/** JSON that never throws on circular or exotic values. */
function safeJson(value) {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "[unserializable]";
  }
}
const IDLE_GRACE_MS = 10_000;
const ABORT_SETTLE_MS = 2_000;

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Exact names and `*` wildcards, e.g. `mcp__guanlan__*`. Never allows anything by default. */
export function isToolAllowed(toolName, patterns) {
  if (!Array.isArray(patterns)) return false;
  return patterns.some((pattern) => typeof pattern === "string" && pattern.length > 0 && globToRegExp(pattern).test(toolName));
}

/** Count image blocks in a rendered message content. */
function imageBlockCount(content) {
  if (!Array.isArray(content)) return 0;
  return content.filter((part) => part?.type === "image").length;
}

/** Images the runtime actually kept on the latest user turn. */
function deliveredImageCount(messages) {
  if (!Array.isArray(messages)) return 0;
  const lastUser = messages.findLast((message) => message.role === "user");
  return imageBlockCount(lastUser?.content);
}

function textOfContent(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/**
 * Permission gate and run observation.
 *
 * The gate is the runtime enforcement point, not the tool declaration: a tool
 * can be visible to the model and still be denied execution here.
 */
function createRunGuard({ capture, allowedTools, maxToolCalls, onEvent, secrets }) {
  return (pi) => {
    let executed = 0;
    pi.on("tool_call", (event) => {
      const record = {
        id: event.toolCallId,
        name: event.toolName,
        status: "pending",
        requestedAt: new Date().toISOString(),
        // Sanitized argument summary: enough to audit a call, never a secret and
        // never a whole document (AGT-038 wants the call traceable in the run).
        inputSummary: redactOpaqueHandles(redactSecrets(safeJson(event.input), secrets)).slice(0, INPUT_PREVIEW_CHARS),
      };
      capture.records.set(event.toolCallId, record);
      capture.order.push(record);
      const startSummary = summarizeToolStart(event.input);
      emit(onEvent, {
        type: "tool_call",
        tool: event.toolName,
        toolCallId: event.toolCallId,
        ...(startSummary ? { summary: startSummary } : {}),
      });

      if (!isToolAllowed(event.toolName, allowedTools)) {
        record.status = "blocked";
        record.reason = "tool_not_granted";
        return {
          block: true,
          reason: `tool_not_granted: ${event.toolName} is not granted to this session`,
        };
      }
      if (executed >= maxToolCalls) {
        record.status = "blocked";
        record.reason = "tool_budget_exhausted";
        capture.budgetExhausted = true;
        return {
          block: true,
          reason: `tool_budget_exhausted: this run allows at most ${maxToolCalls} tool calls`,
          terminate: true,
        };
      }
      executed += 1;
      record.status = "running";
      record.startedAt = Date.now();
      return undefined;
    });

    pi.on("tool_result", (event) => {
      const record = capture.records.get(event.toolCallId);
      if (!record) return;
      record.status = event.isError ? "error" : "ok";
      record.error = Boolean(event.isError);
      if (typeof record.startedAt === "number") record.durationMs = Date.now() - record.startedAt;
      record.resultPreview = redactOpaqueHandles(redactSecrets(textOfContent(event.content), secrets)).slice(
        0,
        RESULT_PREVIEW_CHARS,
      );
      const resultSummary = summarizeToolResult(event.details, { ok: !event.isError });
      emit(onEvent, {
        type: "tool_result",
        tool: event.toolName,
        toolCallId: event.toolCallId,
        status: record.status,
        durationMs: record.durationMs,
        ...(resultSummary ? { summary: resultSummary } : {}),
      });
    });
  };
}

function emit(listener, event) {
  if (typeof listener !== "function") return;
  try {
    listener(event);
  } catch {
    // Observers must not be able to break a run.
  }
}

/**
 * Forward only the incremental text of an assistant message.
 *
 * `AgentSession.subscribe()` emits `message_update` whose `assistantMessageEvent`
 * is the pi-ai `AssistantMessageEvent` (`@earendil-works/pi-ai` `types.d.ts`,
 * `text_delta`). We keep the observer event to `{ type, delta }` on purpose: the
 * full `message`/`partial` carries the whole assistant message and tool calls,
 * and callers only need the incremental text. The delta itself is model output,
 * so it is user data and must never be logged.
 */
function forwardTextDelta(event, listener) {
  const update = event?.assistantMessageEvent;
  if (event?.type !== "message_update" || update?.type !== "text_delta") return;
  if (typeof update.delta !== "string") return;
  emit(listener, { type: "text_delta", delta: update.delta });
}

function normalizePatterns(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry.length === 0)) {
    throw new TypeError(`${name} must be an array of non-empty tool name patterns`);
  }
  return [...new Set(value)];
}

/**
 * Create a reusable runtime bound to one model configuration and tool policy.
 *
 * @param {object} options
 * @param {object} [options.config] validated config; otherwise `loadConfig(env)` runs
 * @param {Record<string,string>} [options.env] environment source when `config` is omitted
 * @param {string[]} [options.allowedTools] execution allowlist (patterns); default: none
 * @param {string[]} [options.exposedTools] model-visible allowlist; default: `allowedTools`
 * @param {object[]} [options.customTools] Pi `ToolDefinition`s registered for this runtime
 * @param {Function[]} [options.extensionFactories] Pi extension factories (e.g. native MCP in AGT-028)
 * @param {string} [options.cwd] session working directory; default: `process.cwd()`
 * @param {string} [options.agentDir] isolated Pi state directory
 * @param {object} [options.modelRuntime] injected Pi ModelRuntime (tests)
 * @param {object} [options.model] injected Pi model (tests)
 * @param {() => string} [options.generateRunId] run id generator; pass one that
 *   matches the run-store pattern so a non-research run stays readable by id
 */
export async function createAgentRuntime(options = {}) {
  const usingProcessEnv = !options.config && (options.env ?? process.env) === process.env;
  const config = options.config ? normalizeConfig(options.config) : loadConfig(options.env ?? process.env);
  // The key is not needed in the environment once the memory-only runtime
  // credential is set; removing it stops extension-spawned child processes
  // (for example native MCP stdio servers) from inheriting it.
  if (usingProcessEnv) delete process.env[CONFIG_KEYS.apiKey];
  // The endpoint address is internal configuration, not user-visible content:
  // keep it out of run records and tool previews alongside the credential.
  const secrets = [config.apiKey, config.baseUrl].filter(Boolean);

  const allowedTools = normalizePatterns(options.allowedTools, "allowedTools");
  const exposedTools =
    options.exposedTools === undefined ? allowedTools : normalizePatterns(options.exposedTools, "exposedTools");
  const customTools = Array.isArray(options.customTools) ? [...options.customTools] : [];
  const extensionFactories = Array.isArray(options.extensionFactories) ? [...options.extensionFactories] : [];
  const cwd = options.cwd ?? process.cwd();
  // Injected run id generator; defaults to a random UUID inside `run()`.
  const generateRunId = options.generateRunId;

  let ownedModelRuntime;
  let modelRuntime = options.modelRuntime;
  let model = options.model;
  if (!modelRuntime || !model) {
    ownedModelRuntime = await createModelRuntime(config);
    modelRuntime = ownedModelRuntime.modelRuntime;
    model = ownedModelRuntime.model;
  }

  const ownedAgentDir = options.agentDir === undefined;
  const agentDir = options.agentDir ?? mkdtempSync(join(tmpdir(), "cloud-pi-agent-"));
  let disposed = false;

  return {
    config: describeConfig(config),
    model: { providerId: config.providerId, modelId: config.modelId, api: config.api },
    description: describeConfig(config),

    /**
     * Run one prompt to completion.
     *
     * @param {string} prompt
     * @param {object} [runOptions]
     * @param {AbortSignal} [runOptions.signal] caller cancellation
     * @param {number} [runOptions.timeoutMs] overrides `CLOUD_PI_RUN_TIMEOUT_MS`
     * @param {Function} [runOptions.onEvent] observes run/tool events plus incremental
     *   assistant text as `{ type: "text_delta", delta }`; never the full message
     * @returns {Promise<object>} classified run record
     */
    async run(prompt, runOptions = {}) {
      if (disposed) throw new RuntimeError("runtime_disposed", "This Agent runtime has been disposed");
      if (typeof prompt !== "string" || prompt.trim().length === 0) {
        throw new TypeError("run(prompt) requires a non-empty prompt string");
      }

      const timeoutMs = runOptions.timeoutMs ?? config.runTimeoutMs;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new TypeError("runOptions.timeoutMs must be a positive number");
      }

      // The provider registration derives image input from this same flag. If an
      // image reaches a runtime whose model is not declared vision-capable, Pi
      // would replace it with a placeholder and the model would answer without
      // seeing it. Fail explicitly instead of silently dropping the image.
      if (
        Array.isArray(runOptions.images) &&
        runOptions.images.length > 0 &&
        config.supportsVision !== true
      ) {
        throw new RuntimeError(
          "vision_not_supported",
          "当前模型不支持图片输入，请切换到支持视觉的模型后再发送图片",
        );
      }

      // Channel and research runs share one id space (AGT-037 trace): callers that
      // persist runs into the run store pass `generateRunId` so a chat runId is
      // readable from `/v1/runs/<id>` like a research runId. The default stays a
      // random UUID for callers that never persist.
      const runId = typeof generateRunId === "function" ? generateRunId() : randomUUID();
      const startedAt = Date.now();
      const capture = { records: new Map(), order: [], budgetExhausted: false };

      let timedOut = false;
      let cancelled = false;
      let stopRequested = false;
      let resolveStop;
      const stopPromise = new Promise((resolvePromise) => {
        resolveStop = resolvePromise;
      });

      let session;
      let unsubscribeSessionEvents;
      const requestStop = (reason) => {
        if (reason === "timeout") timedOut = true;
        else cancelled = true;
        if (stopRequested) return;
        stopRequested = true;
        resolveStop();
        if (session) void session.abort().catch(() => {});
      };
      const onCallerAbort = () => requestStop("cancelled");

      // Stop sources are registered before assembly: an already-aborted caller
      // must never reach the model, and the timeout must cover session setup.
      const timer = setTimeout(() => requestStop("timeout"), timeoutMs);
      if (runOptions.signal) {
        if (runOptions.signal.aborted) requestStop("cancelled");
        else runOptions.signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      const cleanup = () => {
        clearTimeout(timer);
        runOptions.signal?.removeEventListener("abort", onCallerAbort);
      };

      emit(runOptions.onEvent, { type: "run_start", runId });

      let record;
      try {
        if (stopRequested) {
          record = buildStoppedRecord({
            runId,
            config,
            startedAt,
            timeoutMs,
            secrets,
            status: timedOut ? "timeout" : "cancelled",
            beforeModelCall: true,
          });
        } else {
          const resourceLoader = new DefaultResourceLoader({
            cwd,
            agentDir,
            extensionFactories: [
              createRunGuard({ capture, allowedTools, maxToolCalls: config.maxToolCalls, onEvent: runOptions.onEvent, secrets }),
              ...extensionFactories,
            ],
          });

          const setup = (async () => {
            await resourceLoader.reload();
            const created = await createAgentSession({
              cwd,
              agentDir,
              modelRuntime,
              model,
              resourceLoader,
              settingsManager: SettingsManager.inMemory({}),
              sessionManager: SessionManager.inMemory(),
              customTools,
              // Empty list is meaningful: no built-in read/bash/edit/write tools leak in.
              tools: exposedTools,
            });
            try {
              await created.session.bindExtensions({});
              return created.session;
            } catch (error) {
              // A partially bound extension may already own subprocesses or
              // transports. Failure before the session is returned must clean
              // those up as well, not only the normal run/finally path.
              await closeSession(created.session);
              throw error;
            }
          })();

          const setupResult = await Promise.race([
            setup.then((created) => ({ session: created })),
            stopPromise.then(() => ({ stopped: true })),
          ]);

          if (setupResult.stopped) {
            // Assembly may still complete after the stop; close that session.
            setup.then((created) => closeSession(created)).catch(() => {});
            record = buildStoppedRecord({
              runId,
              config,
              startedAt,
              timeoutMs,
              secrets,
              status: timedOut ? "timeout" : "cancelled",
              beforeModelCall: true,
            });
          } else {
            session = setupResult.session;
            let promptError;
            let idleTimedOut = false;
            unsubscribeSessionEvents = session.subscribe((event) => {
              // Pi can compact the transcript after a length stop. Preserve
              // the final assistant frame (including its actual finish reason).
              if (event.type === "message_end" && event.message?.role === "assistant") {
                capture.lastAssistant = event.message;
              }
              forwardTextDelta(event, runOptions.onEvent);
            });

            if (stopRequested) {
              record = buildRunRecord({
                runId,
                config,
                capture,
                session,
                promptError,
                timedOut,
                cancelled,
                idleTimedOut,
                startedAt,
                timeoutMs,
                secrets,
              });
            } else {
              const promptPromise = session.prompt(
                prompt,
                Array.isArray(runOptions.images) && runOptions.images.length > 0
                  ? { images: runOptions.images }
                  : undefined,
              ).then(
                () => undefined,
                (error) => {
                  promptError = error;
                },
              );

              const first = await Promise.race([
                promptPromise.then(() => "settled"),
                stopPromise.then(() => "stopped"),
              ]);

              if (first === "stopped") {
                // A tool that ignores AbortSignal can keep prompt() pending.
                // Wait boundedly so a cooperative prompt settles, then report.
                await raceTimeout(promptPromise, ABORT_SETTLE_MS);
              } else {
                const idle = session.waitForIdle().then(
                  () => true,
                  () => true,
                );
                idleTimedOut = (await raceTimeout(idle, IDLE_GRACE_MS, false)) === false;
              }

              // The gate can pass while Pi's own conversion/resize step drops
              // the image and replaces it with a text placeholder. Treat that as
              // a failed run instead of returning an answer that never saw it.
              if (
                !promptError &&
                !timedOut &&
                !cancelled &&
                Array.isArray(runOptions.images) &&
                runOptions.images.length > 0 &&
                deliveredImageCount(session.messages) < runOptions.images.length
              ) {
                promptError = new RuntimeError(
                  "vision_not_supported",
                  "图片处理失败，未能送达模型；请更换图片（PNG/JPG/WebP）后重试",
                );
              }

              record = buildRunRecord({
                runId,
                config,
                capture,
                session,
                promptError,
                timedOut,
                cancelled,
                idleTimedOut,
                startedAt,
                timeoutMs,
                secrets,
              });
            }
          }
        }
      } catch (error) {
        record = buildFailureRecord({ runId, config, startedAt, timeoutMs, error, secrets });
      } finally {
        cleanup();
        unsubscribeSessionEvents?.();
        if (session) await raceTimeout(closeSession(session), ABORT_SETTLE_MS);
      }

      emit(runOptions.onEvent, { type: "run_end", runId, status: record.status });
      return record;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      ownedModelRuntime?.dispose();
      if (ownedAgentDir) rmSync(agentDir, { recursive: true, force: true });
    },
  };
}

function buildStoppedRecord({ runId, config, startedAt, timeoutMs, secrets, status, beforeModelCall }) {
  const message =
    status === "timeout"
      ? beforeModelCall
        ? "run timed out before the model call started"
        : `run timed out after ${timeoutMs}ms`
      : beforeModelCall
        ? "run was cancelled before the model call started"
        : "run was cancelled by the caller";
  return buildFailureRecord({ runId, config, startedAt, timeoutMs, secrets, status, error: new Error(message) });
}

/** Race a promise against a timer, clearing the timer either way. */
async function raceTimeout(promise, ms, value) {
  let handle;
  const timer = new Promise((resolveTimer) => {
    handle = setTimeout(() => resolveTimer(value), ms);
  });
  try {
    return await Promise.race([promise, timer]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Pi's AgentSession.dispose() does not emit `session_shutdown`, but extensions
 * (notably the native MCP extension) close transports only on that event.
 */
async function closeSession(session) {
  try {
    // A broken extension must not prevent the underlying session from being
    // disposed. The outer run also has a deadline; closeSession needs its own.
    await raceTimeout(
      session.extensionRunner?.emit?.({ type: "session_shutdown", reason: "dispose" }),
      ABORT_SETTLE_MS,
    );
  } catch {
    // Extension shutdown is best effort; disposal must still happen.
  }
  try {
    session.dispose();
  } catch {
    // Disposal is best effort during failure paths.
  }
}

function buildFailureRecord({ runId, config, startedAt, timeoutMs, error, secrets, status = "failed" }) {
  const failure = classifyError(error, {
    secrets,
    timedOut: status === "timeout",
    cancelled: status === "cancelled",
  });
  return {
    runId,
    status,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    model: { providerId: config.providerId, modelId: config.modelId, api: config.api },
    limits: { timeoutMs, maxToolCalls: config.maxToolCalls, maxOutputTokens: config.maxOutputTokens },
    text: "",
    stopReason: null,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 },
    toolCalls: [],
    error: failure,
  };
}

function buildRunRecord({ runId, config, capture, session, promptError, timedOut, cancelled, idleTimedOut, startedAt, timeoutMs, secrets }) {
  const messages = session.messages;
  const lastAssistant = capture.lastAssistant ?? messages.findLast((message) => message.role === "assistant");
  const stats = session.getSessionStats();

  let status = "succeeded";
  let error = null;

  if (timedOut) {
    status = "timeout";
    error = classifyError(promptError ?? new Error(`run timed out after ${timeoutMs}ms`), {
      secrets,
      timedOut: true,
    });
  } else if (cancelled) {
    status = "cancelled";
    error = classifyError(promptError ?? new Error("run was cancelled by the caller"), {
      secrets,
      cancelled: true,
    });
  } else if (promptError) {
    status = "failed";
    error = classifyError(promptError, { secrets });
  } else if (capture.budgetExhausted) {
    // The tool-budget gate terminated the loop. Pi reports the underlying
    // model turn as a normal stop, so without this check the run would look
    // successful with an empty answer even though its work was cut short.
    status = "failed";
    error = classifyError(new RuntimeError("tool_budget_exhausted", TOOL_BUDGET_EXHAUSTED_MESSAGE), { secrets });
  } else if (idleTimedOut) {
    status = "timeout";
    error = classifyError(new Error(`session did not become idle within ${IDLE_GRACE_MS}ms`), {
      secrets,
      timedOut: true,
    });
  } else if (lastAssistant?.stopReason === "error") {
    status = "failed";
    error = classifyError(new Error(lastAssistant.errorMessage ?? "model request failed"), { secrets });
  } else if (lastAssistant?.stopReason === "aborted") {
    status = "cancelled";
    error = classifyError(new Error(lastAssistant.errorMessage ?? "model request aborted"), {
      secrets,
      cancelled: true,
    });
  }

  // A run that never delivered its image must not surface the model's answer to
  // the placeholder text as if it had seen the attachment.
  const text =
    promptError?.code === "vision_not_supported"
      ? ""
      : redactOpaqueHandles(redactSecrets(textOfContent(lastAssistant?.content ?? []), secrets));
  const toolCalls = capture.order.map((record) => ({
    name: record.name,
    toolCallId: record.id,
    status: record.status,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.inputSummary !== undefined ? { inputSummary: record.inputSummary } : {}),
    ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
    ...(record.resultPreview !== undefined ? { resultPreview: record.resultPreview } : {}),
  }));

  return {
    runId,
    status,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    model: {
      providerId: config.providerId,
      modelId: config.modelId,
      api: config.api,
    },
    limits: {
      timeoutMs,
      maxToolCalls: config.maxToolCalls,
      maxOutputTokens: config.maxOutputTokens,
    },
    text,
    stopReason: lastAssistant?.stopReason ?? null,
    usage: {
      input: stats.tokens.input,
      output: stats.tokens.output,
      cacheRead: stats.tokens.cacheRead,
      cacheWrite: stats.tokens.cacheWrite,
      total: stats.tokens.total,
      cost: stats.cost,
    },
    toolCalls,
    error,
  };
}

/**
 * Convenience one-shot helper for callers that do not need a reusable runtime.
 * Creates, runs and disposes the runtime in one call.
 */
export async function runAgentOnce(prompt, options = {}) {
  const runtime = await createAgentRuntime(options);
  try {
    return await runtime.run(prompt, options.runOptions ?? {});
  } finally {
    runtime.dispose();
  }
}
