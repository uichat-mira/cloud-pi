/**
 * AGT-130: deliver a scheduled research result into the owning account's own
 * conversation.
 *
 * This is a delivery *sender*, not a second conversation runtime. The delivery
 * coordinator already owns idempotency (`runId#conversation:<id>`), retries and
 * terminal status; this module only appends the already-composed message as an
 * assistant message in a conversation the verified account actually owns.
 *
 * The account id comes from trusted persisted schedule state (the coordinator
 * copies `schedule.accountId`), never from the report text or the model.
 */
import { isValidAccountId } from "../ask/store.mjs";
import { isValidConversationId } from "../conversation/store.mjs";
import { DELIVERY_ERROR, DeliveryError } from "./contracts.mjs";

/**
 * @param {object} options
 * @param {object} options.conversationStore a `createConversationStore()` instance
 * @param {() => Date} [options.now]
 */
export function createConversationDeliverySender({ conversationStore, now = () => new Date() } = {}) {
  if (!conversationStore || typeof conversationStore.appendMessage !== "function") {
    throw new TypeError("createConversationDeliverySender requires a conversation store");
  }
  const clock = typeof now === "function" ? now : () => new Date(now);

  return async function send({ receiveIdType, receiveId, text, accountId, runId } = {}) {
    if (receiveIdType !== "conversation") {
      throw new DeliveryError(
        DELIVERY_ERROR.INVALID_DESTINATION,
        `conversation sender cannot deliver to ${String(receiveIdType)}`,
      );
    }
    if (!isValidAccountId(accountId)) {
      throw new DeliveryError(
        DELIVERY_ERROR.INVALID_DESTINATION,
        "the schedule has no verified account for this conversation",
      );
    }
    if (!isValidConversationId(receiveId)) {
      throw new DeliveryError(DELIVERY_ERROR.INVALID_DESTINATION, "invalid conversation destination");
    }

    const conversation = await conversationStore.getConversation(accountId, receiveId);
    if (!conversation) {
      // A cross-account or deleted conversation is a terminal destination
      // failure; retrying cannot make it belong to this account.
      throw new DeliveryError(
        DELIVERY_ERROR.INVALID_DESTINATION,
        "the destination conversation does not belong to this account or no longer exists",
      );
    }

    // A crash between the append and the delivery record write would otherwise
    // append the same scheduled result twice on retry. The run id is the stable
    // correlation key already stored on every message.
    if (typeof runId === "string" && runId && typeof conversationStore.findMessagesByRunId === "function") {
      const existing = await conversationStore.findMessagesByRunId(accountId, receiveId, runId);
      const alreadyDelivered = existing.find((message) => message.role === "assistant");
      if (alreadyDelivered) return { messageId: alreadyDelivered.messageId };
    }

    const at = clock().toISOString();
    const message = await conversationStore.appendMessage({
      accountId,
      conversationId: receiveId,
      role: "assistant",
      content: typeof text === "string" ? text : "",
      runId: typeof runId === "string" ? runId : null,
      status: "done",
    });
    await conversationStore.updateConversation(accountId, receiveId, {
      turnCount: conversation.turnCount + 1,
      lastRunId: typeof runId === "string" ? runId : conversation.lastRunId,
      updatedAt: at,
    });
    return { messageId: message.messageId };
  };
}
