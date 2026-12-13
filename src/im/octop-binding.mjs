/**
 * Account-routed turns for sidecar-delivered QQ / WeChat messages (AGT-133).
 *
 * The sidecar only transports platform messages: it calls this runner through
 * the authenticated loopback bridge and sends the returned text back to the
 * originating private chat. This module is the single place that decides
 * whether a message may reach an account conversation:
 *
 *   private message, unbound → binding guidance only, no model call
 *   private message, bound   → run the turn in that account's conversation
 *
 * A missing binding is never turned into a fallback model answer, the IM side
 * never supplies the account id, and one account can never read another
 * account's conversation.
 */
import { IM_PLATFORM_LABELS } from "./bindings.mjs";

const TERMINAL = new Set(["done", "error", "cancelled"]);

function guidanceText(publicOrigin) {
  const origin = typeof publicOrigin === "string" && publicOrigin.trim() ? publicOrigin.trim() : "";
  const where = origin ? `${origin}/im` : "Web 版「IM 绑定」页面";
  return `你还没有绑定 Mira Cloud 账号。请打开 ${where} 登录后扫码绑定 QQ 或微信(iLink)，绑定成功后即可在这里与你的云 Pi 对话。`;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function messageRecord(text, { code } = {}) {
  return {
    status: "succeeded",
    text,
    runId: null,
    ...(code ? { error: { code } } : {}),
  };
}

function abortedRecord() {
  return { status: "cancelled", text: "", error: { code: "cancelled" }, runId: null };
}

/**
 * @param {object} options
 * @param {object} options.bindings createImBindingService() instance
 * @param {object} options.conversation conversation service (AGT-117)
 * @param {object} options.ask ask service (used to await the terminal run)
 * @param {string} [options.publicOrigin] public Web origin used in guidance
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.timeoutMs]
 * @param {() => number} [options.now]
 * @param {Function} [options.log] content-free diagnostic sink
 */
export function createOctopBindingRunner({
  bindings,
  conversation,
  ask,
  publicOrigin,
  pollIntervalMs = 150,
  timeoutMs = 120_000,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (!bindings || typeof bindings.resolveInbound !== "function") {
    throw new TypeError("createOctopBindingRunner requires the IM binding service");
  }
  if (!conversation || typeof conversation.appendMessage !== "function") {
    throw new TypeError("createOctopBindingRunner requires the conversation service");
  }
  if (!ask || typeof ask.get !== "function") {
    throw new TypeError("createOctopBindingRunner requires the ask service");
  }
  const guidance = guidanceText(publicOrigin);

  async function ensureConversation(accountId, binding) {
    if (typeof binding.conversationId === "string" && binding.conversationId) {
      try {
        const existing = await conversation.getConversation(binding.conversationId, { accountId });
        if (existing?.conversationId) return existing.conversationId;
      } catch {
        // A conversation deleted from the Web client is recreated below.
      }
    }
    const label = IM_PLATFORM_LABELS[binding.platform] ?? "IM";
    const created = await conversation.createConversation({ title: `${label}对话` }, { accountId });
    return created.conversationId;
  }

  async function awaitTerminal(runId, accountId, signal) {
    const deadline = now() + timeoutMs;
    for (;;) {
      const run = await ask.get(runId, { accountId });
      if (run && TERMINAL.has(run.status)) return { run, timedOut: false };
      if (signal?.aborted) return { run, timedOut: false, aborted: true };
      if (now() >= deadline) return { run, timedOut: true };
      await sleep(pollIntervalMs, signal);
    }
  }

  async function runAccountTurn({ accountId, binding, text, signal }) {
    const conversationId = await ensureConversation(accountId, binding);
    const created = await conversation.appendMessage(conversationId, { content: text }, { accountId });
    let outcome;
    try {
      outcome = await awaitTerminal(created.runId, accountId, signal);
    } catch (error) {
      log({ level: "warn", event: "octop_im_turn_wait_failed", code: String(error?.code ?? error?.name ?? "error") });
      return {
        status: "failed",
        text: "",
        runId: created.runId,
        conversationId,
        error: { code: "run_unavailable" },
      };
    }

    if (outcome.aborted || outcome.timedOut) {
      try {
        await ask.cancel(created.runId, { accountId });
      } catch {
        // The run may already be terminal.
      }
    }
    if (outcome.aborted) return { ...abortedRecord(), runId: created.runId, conversationId };
    if (outcome.timedOut) {
      return { status: "timeout", text: "", runId: created.runId, conversationId, error: { code: "timeout" } };
    }

    const run = outcome.run ?? {};
    const status = run.status === "done" ? "succeeded" : run.status === "cancelled" ? "cancelled" : "failed";
    try {
      await bindings.touchInbound({
        platform: binding.platform,
        externalUserId: binding.externalUserId,
        conversationId,
      });
    } catch (error) {
      log({ level: "warn", event: "octop_im_touch_failed", code: String(error?.code ?? error?.name ?? "error") });
    }
    return {
      status,
      text: typeof run.answer === "string" ? run.answer : "",
      runId: created.runId,
      conversationId,
      ...(status === "failed" ? { error: { code: "run_failed" } } : {}),
    };
  }

  return {
    guidance,
    /**
     * @param {{platform:string, externalUserId:string, text:string, signal?:AbortSignal}} input
     */
    async runTurn(input = {}) {
      const { platform, externalUserId, text, signal } = input;
      if (typeof externalUserId !== "string" || externalUserId.length === 0) {
        return messageRecord(guidance, { code: "missing_identity" });
      }
      let binding;
      try {
        binding = await bindings.resolveInbound({ platform, externalUserId });
      } catch (error) {
        log({ level: "warn", event: "octop_im_resolve_failed", code: String(error?.code ?? error?.name ?? "error") });
        return messageRecord(guidance, { code: "unbound" });
      }
      if (!binding) return messageRecord(guidance, { code: "unbound" });
      return await runAccountTurn({ accountId: binding.accountId, binding, text: String(text ?? ""), signal });
    },
  };
}
