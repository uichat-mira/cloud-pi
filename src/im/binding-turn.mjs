/**
 * Shared account-routed turn runner for IM bindings (AGT-129 / AGT-133).
 *
 * Feishu token bindings and octop-gateway QR bindings differ only in how an
 * external IM identity becomes a binding. Once a binding exists, the turn must
 * be routed identically: append to the account-owned conversation, wait for
 * the terminal run, then update the binding's last-active conversation. Keeping
 * that logic in one place prevents the two channels from drifting apart.
 *
 * This module never decides whether an identity is bound; callers resolve the
 * binding first. A missing or invalid binding must be turned into binding
 * guidance by the caller, never into a model call.
 */

const TERMINAL = new Set(["done", "error", "cancelled"]);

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

export function abortedTurnRecord() {
  return { status: "cancelled", text: "", error: { code: "cancelled" }, runId: null };
}

export function bindingMessageRecord(text, { code } = {}) {
  return {
    status: "succeeded",
    text,
    runId: null,
    ...(code ? { error: { code } } : {}),
  };
}

/**
 * @param {object} options
 * @param {object} options.bindings createImBindingService() instance
 * @param {object} options.conversation conversation service (AGT-117)
 * @param {object} options.ask ask service (used to await the terminal run)
 * @param {string} options.conversationTitle title used when a conversation is recreated
 * @param {string} [options.eventPrefix] log event prefix, e.g. "feishu" / "octop"
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.timeoutMs]
 * @param {() => number} [options.now]
 * @param {Function} [options.log] content-free diagnostic sink
 */
export function createBindingTurnRunner({
  bindings,
  conversation,
  ask,
  conversationTitle,
  eventPrefix = "im",
  pollIntervalMs = 150,
  timeoutMs = 120_000,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (!bindings || typeof bindings.touchInbound !== "function") {
    throw new TypeError("createBindingTurnRunner requires the IM binding service");
  }
  if (!conversation || typeof conversation.appendMessage !== "function") {
    throw new TypeError("createBindingTurnRunner requires the conversation service");
  }
  if (!ask || typeof ask.get !== "function") {
    throw new TypeError("createBindingTurnRunner requires the ask service");
  }
  if (
    (typeof conversationTitle !== "string" || conversationTitle.length === 0) &&
    typeof conversationTitle !== "function"
  ) {
    throw new TypeError("createBindingTurnRunner requires a conversation title");
  }

  function conversationTitleFor(binding) {
    return typeof conversationTitle === "function" ? conversationTitle(binding) : conversationTitle;
  }

  async function ensureConversation(accountId, binding) {
    if (typeof binding.conversationId === "string" && binding.conversationId) {
      try {
        const existing = await conversation.getConversation(binding.conversationId, { accountId });
        if (existing?.conversationId) return existing.conversationId;
      } catch {
        // A conversation deleted from the Web client is recreated below.
      }
    }
    const created = await conversation.createConversation({ title: conversationTitleFor(binding) }, { accountId });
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
      log({
        level: "warn",
        event: `${eventPrefix}_im_turn_wait_failed`,
        code: String(error?.code ?? error?.name ?? "error"),
      });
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
    if (outcome.aborted) return { ...abortedTurnRecord(), runId: created.runId, conversationId };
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
      log({
        level: "warn",
        event: `${eventPrefix}_im_touch_failed`,
        code: String(error?.code ?? error?.name ?? "error"),
      });
    }
    return {
      status,
      text: typeof run.answer === "string" ? run.answer : "",
      runId: created.runId,
      conversationId,
      ...(status === "failed" ? { error: { code: "run_failed" } } : {}),
    };
  }

  return { ensureConversation, awaitTerminal, runAccountTurn };
}
