/**
 * Feishu private-chat binding gate and account-routed turn (AGT-129).
 *
 * This wraps the existing Agent runner used by the Feishu channel:
 *
 *   private chat → /bind <token>  → redeem the one-time token, no model call
 *   private chat, unbound         → binding guidance only, no model call
 *   private chat, bound           → run the turn in that account's conversation
 *   group chat                    → existing generic channel behavior (no account)
 *
 * The wrapper is deliberately the only place that decides whether a message
 * may reach the account conversation. A missing binding is never turned into a
 * fallback model answer, and the IM side never supplies the account id.
 */

import { bindingMessageRecord as messageRecord, createBindingTurnRunner } from "./binding-turn.mjs";

export const BIND_COMMANDS = Object.freeze(["/bind", "/绑定"]);

export const BIND_REPLIES = Object.freeze({
  usage: "用法：在私聊中发送 /bind <绑定码>。绑定码请在 Web 版「IM 绑定」页面登录后生成。",
  success: "绑定成功。现在可以在这个私聊里直接与你的云 Pi 对话。",
  alreadyBound: "这个飞书账号已绑定到当前 Mira 账号，可以直接开始对话。",
  invalid: "绑定码无效或已过期，请在 Web 版「IM 绑定」页面重新生成。",
  identityTaken: "这个飞书账号已绑定其他 Mira 账号。请先在原账号的 Web 页面解绑后再试。",
  missingIdentity: "无法确认你的飞书身份，暂时不能绑定。",
});

const GUIDANCE_BASE =
  "你还没有绑定 Mira Cloud 账号。请在 Web 版「IM 绑定」页面登录后生成一次性绑定码，然后在本私聊发送：/bind <绑定码>。绑定后即可在这里与你的云 Pi 对话。";

/**
 * Parse only an explicit bind command. Ordinary prose containing "/bind" is
 * chat text, not a binding attempt.
 */
export function parseBindCommand(text) {
  if (typeof text !== "string") return { isBind: false, token: "" };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { isBind: false, token: "" };
  for (const command of BIND_COMMANDS) {
    if (!trimmed.startsWith(command)) continue;
    const rest = trimmed.slice(command.length);
    if (rest.length > 0 && !/^\s/.test(rest)) continue;
    return { isBind: true, token: rest.trim() };
  }
  return { isBind: false, token: "" };
}

/**
 * @param {object} options
 * @param {object} options.bindings createImBindingService() instance
 * @param {object} options.conversation conversation service (AGT-117)
 * @param {object} options.ask ask service (used to await the terminal run)
 * @param {Function} [options.fallbackRunTurn] existing runner for non-p2p chats
 * @param {string} [options.publicOrigin] public Web origin used in guidance
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.timeoutMs]
 * @param {() => number} [options.now]
 * @param {Function} [options.log] content-free diagnostic sink
 */
export function createFeishuBindingRunner({
  bindings,
  conversation,
  ask,
  fallbackRunTurn,
  publicOrigin,
  pollIntervalMs = 150,
  timeoutMs = 120_000,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const guidance = (() => {
    const origin = typeof publicOrigin === "string" && publicOrigin.trim() ? publicOrigin.trim() : "";
    if (!origin) return GUIDANCE_BASE;
    return GUIDANCE_BASE.replace("请在 Web 版「IM 绑定」页面", `请打开 ${origin}/im 登录后`);
  })();

  const { runAccountTurn } = createBindingTurnRunner({
    bindings,
    conversation,
    ask,
    conversationTitle: "飞书对话",
    eventPrefix: "feishu",
    pollIntervalMs,
    timeoutMs,
    now,
    log,
  });

  return {
    guidance,
    /**
     * @param {{text:string, chatType?:string, senderOpenId?:string, signal?:AbortSignal}} input
     */
    async runTurn(input = {}) {
      const { text, chatType, senderOpenId, signal } = input;
      if (chatType !== "p2p") {
        if (typeof fallbackRunTurn === "function") return await fallbackRunTurn(input);
        return {
          status: "failed",
          text: "",
          error: { code: "binding_requires_private_chat" },
        };
      }

      if (typeof senderOpenId !== "string" || senderOpenId.length === 0) {
        return messageRecord(BIND_REPLIES.missingIdentity, { code: "missing_identity" });
      }

      const command = parseBindCommand(text);
      if (command.isBind) {
        if (!command.token) return messageRecord(BIND_REPLIES.usage, { code: "bind_token_missing" });
        let result;
        try {
          result = await bindings.bindFromInbound({
            platform: "feishu",
            externalUserId: senderOpenId,
            token: command.token,
          });
        } catch (error) {
          log({ level: "warn", event: "feishu_bind_failed", code: String(error?.code ?? error?.name ?? "error") });
          return messageRecord(BIND_REPLIES.invalid, { code: "bind_failed" });
        }
        if (result.ok) {
          return messageRecord(result.alreadyBound ? BIND_REPLIES.alreadyBound : BIND_REPLIES.success);
        }
        if (result.code === "identity_already_bound") {
          return messageRecord(BIND_REPLIES.identityTaken, { code: "identity_already_bound" });
        }
        return messageRecord(BIND_REPLIES.invalid, { code: result.code ?? "invalid_token" });
      }

      const binding = await bindings.resolveInbound({ platform: "feishu", externalUserId: senderOpenId });
      if (!binding) {
        return messageRecord(guidance, { code: "unbound" });
      }

      return await runAccountTurn({ accountId: binding.accountId, binding, text, signal });
    },
  };
}
