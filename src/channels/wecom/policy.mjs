/**
 * WeCom determines who may contact the bot. Group text must still explicitly
 * address it. Neither route grants any private account or tool access.
 */
import { stripBotMention } from "./events.mjs";

export const WECOM_ROUTE = Object.freeze({
  SINGLE: "single",
  GROUP: "group",
});

export const WECOM_IGNORE_REASON = Object.freeze({
  NON_USER_SOURCE: "non_user_source",
  UNSUPPORTED_MESSAGE_TYPE: "unsupported_message_type",
  MENTION_REQUIRED: "mention_required",
  BOT_NAME_UNCONFIGURED: "bot_name_unconfigured",
  EMPTY_TEXT: "empty_text",
});

/**
 * @param {object} event normalized event from `normalizeWecomMessageEvent`
 * @param {{botName?: string, botId?: string}} [policy]
 * @returns {{allowed: boolean, kind: string, reason: string, text: string}}
 */
export function decideWecomRoute(event, policy = {}) {
  const { botName, botId } = policy;
  if (event?.senderType !== "user" || !event.senderUserId || event.senderUserId === botId) {
    return reject(WECOM_IGNORE_REASON.NON_USER_SOURCE, "", "application");
  }
  if (event?.messageType !== "text") {
    return reject(WECOM_IGNORE_REASON.UNSUPPORTED_MESSAGE_TYPE, "", event?.chatType ?? "unknown");
  }

  if (event.chatType === "single") {
    const text = (event.text ?? "").trim();
    if (text.length === 0) return reject(WECOM_IGNORE_REASON.EMPTY_TEXT, "", WECOM_ROUTE.SINGLE);
    return { allowed: true, kind: WECOM_ROUTE.SINGLE, reason: "single_message", text };
  }

  if (event.chatType === "group") {
    // Without a configured display name the mention cannot be proven at all.
    if (typeof botName !== "string" || botName.length === 0) {
      return reject(WECOM_IGNORE_REASON.BOT_NAME_UNCONFIGURED, "", WECOM_ROUTE.GROUP);
    }
    const stripped = stripBotMention(event.text, botName);
    if (!stripped.mentioned) return reject(WECOM_IGNORE_REASON.MENTION_REQUIRED, "", WECOM_ROUTE.GROUP);
    if (stripped.text.length === 0) return reject(WECOM_IGNORE_REASON.EMPTY_TEXT, "", WECOM_ROUTE.GROUP);
    return { allowed: true, kind: WECOM_ROUTE.GROUP, reason: "group_mention", text: stripped.text };
  }

  return reject(WECOM_IGNORE_REASON.UNSUPPORTED_MESSAGE_TYPE, "", "unknown");
}

function reject(reason, text, kind) {
  return { allowed: false, kind, reason, text };
}
