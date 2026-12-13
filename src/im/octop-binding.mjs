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
import { bindingMessageRecord as messageRecord, createBindingTurnRunner } from "./binding-turn.mjs";

function guidanceText(publicOrigin) {
  const origin = typeof publicOrigin === "string" && publicOrigin.trim() ? publicOrigin.trim() : "";
  const where = origin ? `${origin}/im` : "Web 版「IM 绑定」页面";
  return `你还没有绑定 Mira Cloud 账号。请打开 ${where} 登录后扫码绑定 QQ 或微信(iLink)，绑定成功后即可在这里与你的云 Pi 对话。`;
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
  const guidance = guidanceText(publicOrigin);

  const { runAccountTurn } = createBindingTurnRunner({
    bindings,
    conversation,
    ask,
    conversationTitle: (binding) => `${IM_PLATFORM_LABELS[binding.platform] ?? "IM"}对话`,
    eventPrefix: "octop",
    pollIntervalMs,
    timeoutMs,
    now,
    log,
  });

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
