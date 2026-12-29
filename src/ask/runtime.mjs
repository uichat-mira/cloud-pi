/**
 * Ask runtime adapter (AGT-107).
 *
 * The Ask service consumes a minimal single-turn runtime:
 *
 *   run(prompt, { signal, onEvent }) -> { status, text, usage, stopReason? }
 *
 * Cloud Pi already owns one execution kernel: the Agent Runtime port loaded by
 * the composition root (`src/research/port.mjs`). This module only translates
 * that port's `runAgent(spec)` shape into the Ask service's `run()` shape. It
 * does not register providers, read credentials or assemble a second session.
 */
import { assertImageBlocks } from "../conversation/attachments.mjs";
import { buildAskSystemPrompt } from "./prompt.mjs";

/** Map an Agent Runtime port result onto the Ask runtime result contract. */
export function mapAskRuntimeResult(record) {
  const raw = record && typeof record === "object" ? record : {};
  const usage = raw.usage && typeof raw.usage === "object" ? raw.usage : {};
  const input =
    typeof usage.inputTokens === "number" ? usage.inputTokens : Number.isFinite(usage.input) ? usage.input : 0;
  const output =
    typeof usage.outputTokens === "number" ? usage.outputTokens : Number.isFinite(usage.output) ? usage.output : 0;
  const total = typeof usage.totalTokens === "number" ? usage.totalTokens : input + output;
  const status = raw.status === "completed" ? "succeeded" : raw.status;
  const rawError = raw.error && typeof raw.error === "object" ? raw.error : null;
  const error = rawError
    ? {
        code: typeof rawError.code === "string" ? rawError.code : "provider_error",
        message: typeof rawError.message === "string" ? rawError.message : "",
      }
    : null;
  return {
    status,
    text: typeof raw.text === "string" ? raw.text : "",
    stopReason: status !== "succeeded" ? "error" : raw.stopReason === "length" ? "length" : "stop",
    usage: { input, output, total, usageSource: usage.source === "unknown" ? "estimated" : "provider" },
    ...(error ? { error } : {}),
  };
}

/**
 * Turn budgets for an Ask run. A tool-bearing turn needs a few model/tool
 * round-trips (search → read → answer); a plain ask stays single-turn.
 */
export const ASK_RUNTIME_LIMITS = Object.freeze({
  // Covers a full research + file/office chain (for example 6 research calls
  // plus workspace_write / office_create_docx) without terminating midway.
  maxTurnsWithTools: 16,
  maxTurnsPlain: 1,
});

/**
 * @param {{ runtimePort?: object, maxTurnsWithTools?: number, maxTurnsPlain?: number }} [options]
 *   `runtimePort` is the AgentRuntimePort already constructed by the unified
 *   composition root; no second provider client is created here.
 */
export function createAskRuntimeAdapter({
  runtimePort = null,
  maxTurnsWithTools = ASK_RUNTIME_LIMITS.maxTurnsWithTools,
  maxTurnsPlain = ASK_RUNTIME_LIMITS.maxTurnsPlain,
} = {}) {
  return {
    model: runtimePort?.model ?? null,
    /**
     * @param {string} prompt
     * @param {{signal?: AbortSignal, onEvent?: Function, customTools?: object[], model?: object,
     *   images?: object[], maxOutputTokens?: number}} [options]
     */
    async run(prompt, { signal, onEvent, customTools, model, images, maxOutputTokens } = {}) {
      if (!runtimePort || typeof runtimePort.runAgent !== "function") {
        throw Object.assign(new Error("ask runtime is not configured"), { code: "runtime_unavailable" });
      }
      const tools = Array.isArray(customTools) ? customTools : [];
      const hasTools = tools.length > 0;
      const maxTurns = hasTools ? maxTurnsWithTools : maxTurnsPlain;
      // Re-check the Pi image blocks at the model boundary. A malformed block
      // must fail the run, never be dropped while the text prompt still sends.
      assertImageBlocks(images);
      const result = await runtimePort.runAgent({
        systemPrompt: buildAskSystemPrompt({ tools }),
        prompt,
        customTools: tools,
        ...(model ? { model } : {}),
        ...(Array.isArray(images) && images.length > 0 ? { images } : {}),
        // The runtime has no native turn counter; each tool call consumes a
        // turn, so the same number bounds tool-bearing round-trips. This keeps
        // a failed/retried tool sequence from looping indefinitely.
        limits: {
          maxTurns,
          ...(hasTools ? { maxToolCalls: maxTurns } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        },
        signal,
        onEvent,
        metadata: { purpose: "ask" },
      });
      return mapAskRuntimeResult(result);
    },
  };
}
