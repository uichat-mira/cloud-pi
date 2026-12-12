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
  return {
    status,
    text: typeof raw.text === "string" ? raw.text : "",
    stopReason: status === "succeeded" ? "stop" : "error",
    usage: { input, output, total, usageSource: usage.source === "unknown" ? "estimated" : "provider" },
  };
}

/**
 * @param {{ runtimePort?: object }} [options]
 *   `runtimePort` is the AgentRuntimePort already constructed by the unified
 *   composition root; no second provider client is created here.
 */
export function createAskRuntimeAdapter({ runtimePort = null } = {}) {
  return {
    model: runtimePort?.model ?? null,
    async run(prompt, { signal, onEvent, customTools } = {}) {
      if (!runtimePort || typeof runtimePort.runAgent !== "function") {
        throw Object.assign(new Error("ask runtime is not configured"), { code: "runtime_unavailable" });
      }
      const tools = Array.isArray(customTools) ? customTools : [];
      const result = await runtimePort.runAgent({
        systemPrompt: "",
        prompt,
        customTools: tools,
        // A tool call needs an extra model turn; a plain ask stays single-turn.
        limits: { maxTurns: tools.length > 0 ? 3 : 1 },
        signal,
        onEvent,
        metadata: { purpose: "ask" },
      });
      return mapAskRuntimeResult(result);
    },
  };
}
