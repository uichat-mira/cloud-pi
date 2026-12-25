/**
 * Native IM private-message channel runtime (AGT-138).
 *
 * After a QR binding succeeds this manager keeps exactly one connection per
 * active account/platform binding:
 *
 *   QQ     official QQBot SDK WebSocket; C2C text and group @ text
 *   WeChat iLink long-poll `getupdates`; text only
 *
 * Inbound C2C text is routed through the shared `binding-turn` runner, so
 * account resolution, conversation ownership and the model call stay identical
 * to the octop sidecar path. QQ group @ messages use a separate stateless,
 * tool-free runner and never touch the bound account conversation. This module
 * never accepts an account id from the IM side: the binding record is the only
 * source of the owning account.
 */
import { IM_PLATFORM_LABELS } from "../bindings.mjs";
import { createBindingTurnRunner } from "../binding-turn.mjs";
import { NATIVE_ERROR_CODES, NativeTransportError, sanitizeSummary, text } from "./errors.mjs";
import { createQqGroupAgentRunner } from "./qq-runner.mjs";
import { createQqGroupHistoryStore } from "./qq-group-history.mjs";
import { assertWeixinBaseUrl, createWeixinIlinkClient } from "./weixin.mjs";

const MESSAGE_ITEM_TEXT = 1;
const MESSAGE_ITEM_VOICE = 3;
const DEFAULT_RECONCILE_INTERVAL_MS = 15_000;
const DEFAULT_RETRY_MS = 3_000;
const DEFAULT_WEIXIN_POLL_TIMEOUT_MS = 40_000;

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

function keyOf(binding) {
  return `${binding.accountId}:${binding.platform}`;
}

function senderMatchesBinding(binding, senderId) {
  const expected = text(binding?.externalUserId);
  const actual = text(senderId);
  return Boolean(expected) && Boolean(actual) && actual === expected;
}

function qqGroupMentioned(message, appId) {
  if (message?.rawEventType === "GROUP_AT_MESSAGE_CREATE") return true;
  if (Array.isArray(message?.mentions) && message.mentions.some((mention) => mention?.is_you === true)) {
    return true;
  }
  const content = text(message?.content);
  if (!appId || !content) return false;
  return content.includes(`<@!${appId}>`) || content.includes(`<@${appId}>`);
}

function stripQqMentionMarkup(content) {
  return text(content).replace(/<@!?[^>]+>/g, "").trim();
}

function qqGroupReplyTarget(message) {
  const target = message?.replyTarget;
  if (target?.scope === "group" && text(target.targetId)) return target;
  const groupOpenid = text(message?.groupOpenid);
  if (!groupOpenid) return null;
  const msgId = text(message?.messageId);
  return { scope: "group", targetId: groupOpenid, ...(msgId ? { msgId } : {}) };
}

function extractWeixinText(message) {
  const items = Array.isArray(message?.item_list) ? message.item_list : [];
  const parts = [];
  for (const item of items) {
    if (item?.type === MESSAGE_ITEM_TEXT && text(item?.text_item?.text)) {
      parts.push(text(item.text_item.text));
    } else if (item?.type === MESSAGE_ITEM_VOICE && text(item?.voice_item?.text)) {
      parts.push(text(item.voice_item.text));
    }
  }
  return parts.join("\n").trim();
}

/**
 * @param {object} options
 * @param {object} options.bindings createImBindingService() instance
 * @param {object} options.conversation conversation service
 * @param {object} options.ask ask service
 * @param {string} [options.publicOrigin]
 * @param {Record<string,string|undefined>} [options.env]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {Function} [options.qqBotFactory] async (credentials) => QQBot-like
 * @param {Function} [options.qqGroupRunnerFactory] async () => QQ group chat runner (tests)
 * @param {Function} [options.weixinClientFactory] (credentials) => iLink client
 * @param {() => string} [options.generateRunId] shared run id generator
 * @param {() => number} [options.now]
 * @param {object} [options.logger]
 * @param {number} [options.reconcileIntervalMs]
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.timeoutMs]
 * @param {string[]} [options.platforms]
 */
export function createNativeImChannelManager({
  bindings,
  conversation,
  ask,
  publicOrigin,
  env = process.env,
  fetchImpl = globalThis.fetch,
  qqBotFactory = null,
  qqGroupRunnerFactory = null,
  weixinClientFactory = null,
  generateRunId,
  now = () => Date.now(),
  logger = {},
  reconcileIntervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
  pollIntervalMs = 150,
  timeoutMs = 120_000,
  platforms = ["qq", "wechat"],
} = {}) {
  if (!bindings || typeof bindings.listActiveQrBindings !== "function") {
    throw new TypeError("createNativeImChannelManager requires the IM binding service");
  }
  if (!bindings || typeof bindings.readCredentials !== "function") {
    throw new TypeError("createNativeImChannelManager requires readCredentials on the binding service");
  }

  // Construct the shared turn runner lazily. The app can be assembled with a
  // minimal fake conversation in tests that never bind a QR platform; those
  // assemblies must not require the full conversation API.
  let turnRunner = null;
  function runTurn(input) {
    if (!turnRunner) {
      turnRunner = createBindingTurnRunner({
        bindings,
        conversation,
        ask,
        conversationTitle: (binding) => `${IM_PLATFORM_LABELS[binding.platform] ?? "IM"}对话`,
        eventPrefix: "native",
        pollIntervalMs,
        timeoutMs,
        now,
        log: (record) => logger.warn?.(`native: ${record.event} (${record.code ?? "error"})`),
      });
    }
    return turnRunner.runAccountTurn(input);
  }

  const workers = new Map();
  const platformAllow = new Set(platforms);
  let timer = null;
  let stopped = false;
  let reconciling = null;
  let qqGroupRunner = null;
  let qqGroupRunnerPromise = null;
  const qqGroupHistory = createQqGroupHistoryStore();

  async function getQqGroupRunner() {
    if (qqGroupRunner) return qqGroupRunner;
    if (!qqGroupRunnerPromise) {
      qqGroupRunnerPromise = (async () => {
        const runner =
          typeof qqGroupRunnerFactory === "function"
            ? await qqGroupRunnerFactory()
            : createQqGroupAgentRunner({ env, generateRunId });
        if (!runner || typeof runner.runTurn !== "function") {
          throw new NativeTransportError(
            NATIVE_ERROR_CODES.notConfigured,
            "the QQ group runner is unavailable",
            "qq_group_runner_invalid",
          );
        }
        qqGroupRunner = runner;
        return runner;
      })();
      qqGroupRunnerPromise.catch(() => {
        qqGroupRunnerPromise = null;
      });
    }
    return await qqGroupRunnerPromise;
  }

  async function resolveQqBotFactory() {
    if (typeof qqBotFactory === "function") return qqBotFactory;
    const { loadQqBotClass } = await import("./qq.mjs");
    const QQBot = await loadQqBotClass();
    return (options) => new QQBot(options);
  }

  async function startQqWorker(binding, credentials) {
    if (credentials.kind !== "qq") {
      throw new NativeTransportError(
        NATIVE_ERROR_CODES.upstreamRejected,
        "the stored QQ credential is not a QQ bot credential",
        "invalid_credentials",
      );
    }
    const factory = await resolveQqBotFactory();
    const bot = await factory({
      appId: credentials.appId,
      appSecret: credentials.secret,
      accountId: binding.accountId,
      transport: "websocket",
    });
    if (!bot || typeof bot.on !== "function" || typeof bot.start !== "function" || typeof bot.stop !== "function") {
      throw new NativeTransportError(
        NATIVE_ERROR_CODES.notConfigured,
        "the QQ messaging SDK returned an invalid client",
        "invalid_client",
      );
    }

    let stopped = false;

    async function handleGroupMessage(message) {
      if (stopped) return;
      if (message?.senderIsBot === true || message?.author?.isBot === true) return;
      const content = stripQqMentionMarkup(message?.content);
      if (!content) return;
      const target = qqGroupReplyTarget(message);
      const groupKey = text(message?.groupOpenid) || text(target?.targetId);
      if (!groupKey) return;
      const mentioned = qqGroupMentioned(message, credentials.appId);
      const history = qqGroupHistory.list(groupKey);
      qqGroupHistory.append(groupKey, {
        messageId: text(message?.messageId),
        senderId: text(message?.author?.id ?? message?.senderId),
        senderName: text(message?.author?.name ?? message?.senderName),
        content,
        at: now(),
      });
      if (!mentioned || !target) return;
      let runner;
      try {
        runner = await getQqGroupRunner();
      } catch (error) {
        logger.warn?.(`native: qq group runner unavailable (${sanitizeSummary(error?.message) || error?.code || "unknown"})`);
        return;
      }
      if (stopped) return;
      try {
        const result = await runner.runTurn({ text: content, history });
        if (!stopped && result?.text) await bot.sendText(target, result.text);
      } catch (error) {
        logger.warn?.(`native: qq group turn failed (${error?.code ?? error?.name ?? "error"})`);
      }
    }

    bot.on("message", async (_ctx, message) => {
      if (stopped) return;
      if (message?.kind === "group") {
        await handleGroupMessage(message);
        return;
      }
      if (message?.kind !== "c2c") return;
      const externalUserId = text(message?.author?.id ?? message?.senderId);
      const content = text(message?.content);
      if (!externalUserId || !content) return;
      if (!senderMatchesBinding(binding, externalUserId)) {
        logger.warn?.("native: qq inbound dropped (sender_mismatch)");
        return;
      }
      try {
        const result = await runTurn({
          accountId: binding.accountId,
          binding,
          text: content,
        });
        if (result?.text) await bot.sendText(message.replyTarget, result.text);
      } catch (error) {
        logger.warn?.(`native: qq turn failed (${error?.code ?? "error"})`);
      }
    });
    bot.on("error", (error) => {
      logger.warn?.(`native: qq connection error (${sanitizeSummary(error?.message) || "unknown"})`);
    });
    // Connect in the background so one slow platform cannot block app startup
    // or another binding's worker.
    void bot.start().catch((error) => {
      logger.warn?.(`native: qq connection start failed (${error?.code ?? "error"})`);
    });

    return {
      platform: "qq",
      accountId: binding.accountId,
      async stop() {
        stopped = true;
        await bot.stop().catch(() => {});
      },
    };
  }

  async function startWeixinWorker(binding, credentials) {
    if (credentials.kind !== "wechat") {
      throw new NativeTransportError(
        NATIVE_ERROR_CODES.upstreamRejected,
        "the stored WeChat credential is not an iLink credential",
        "invalid_credentials",
      );
    }
    const baseUrl = assertWeixinBaseUrl(credentials.baseUrl, { source: "credential" });
    const factory =
      typeof weixinClientFactory === "function"
        ? weixinClientFactory
        : (input) =>
            createWeixinIlinkClient({
              baseUrl: input.baseUrl,
              token: input.botToken,
              fetchImpl,
              timeoutMs: DEFAULT_WEIXIN_POLL_TIMEOUT_MS,
              logger,
            });
    const client = factory({ baseUrl, botToken: credentials.botToken });
    const controller = new AbortController();
    let stopped = false;
    let getUpdatesBuf = "";

    const loop = async () => {
      while (!stopped && !controller.signal.aborted) {
        let response;
        try {
          response = await client.getUpdates({ getUpdatesBuf, signal: controller.signal });
        } catch (error) {
          if (stopped || controller.signal.aborted) return;
          logger.warn?.(`native: weixin getupdates failed (${error?.code ?? "error"})`);
          await sleep(DEFAULT_RETRY_MS, controller.signal);
          continue;
        }
        if (stopped || controller.signal.aborted) return;
        if (response && (response.errcode || response.ret)) {
          logger.warn?.(`native: weixin getupdates rejected (${response.errcode ?? response.ret})`);
          await sleep(DEFAULT_RETRY_MS, controller.signal);
          continue;
        }
        if (text(response?.get_updates_buf)) getUpdatesBuf = text(response.get_updates_buf);
        const messages = Array.isArray(response?.msgs) ? response.msgs : [];
        for (const message of messages) {
          if (stopped || controller.signal.aborted) return;
          const externalUserId = text(message?.from_user_id);
          const content = extractWeixinText(message);
          if (!externalUserId || !content) continue;
          if (!senderMatchesBinding(binding, externalUserId)) {
            logger.warn?.("native: weixin inbound dropped (sender_mismatch)");
            continue;
          }
          try {
            const result = await runTurn({
              accountId: binding.accountId,
              binding,
              text: content,
              signal: controller.signal,
            });
            if (result?.text) {
              await client.sendText({
                toUserId: externalUserId,
                contextToken: text(message?.context_token),
                text: result.text,
                signal: controller.signal,
              });
            }
          } catch (error) {
            if (stopped || controller.signal.aborted) return;
            logger.warn?.(`native: weixin turn failed (${error?.code ?? "error"})`);
          }
        }
      }
    };

    const task = loop().catch((error) => {
      logger.warn?.(`native: weixin loop stopped (${error?.code ?? "error"})`);
    });

    return {
      platform: "wechat",
      accountId: binding.accountId,
      async stop() {
        stopped = true;
        controller.abort();
        await task;
      },
    };
  }

  async function reconcile() {
    if (stopped) return { started: 0, stopped: 0 };
    const active = await bindings.listActiveQrBindings();
    const desired = new Map();
    for (const binding of active) {
      if (!platformAllow.has(binding.platform)) continue;
      desired.set(keyOf(binding), binding);
    }

    let stoppedCount = 0;
    for (const [key, worker] of [...workers]) {
      if (desired.has(key)) continue;
      workers.delete(key);
      stoppedCount += 1;
      await worker.stop().catch(() => {});
    }

    let started = 0;
    for (const [key, binding] of desired) {
      if (workers.has(key)) continue;
      let credentials;
      try {
        credentials = await bindings.readCredentials(binding.accountId, binding.platform);
      } catch (error) {
        logger.warn?.(`native: could not read ${binding.platform} credential (${error?.code ?? "error"})`);
        continue;
      }
      if (!credentials) continue;
      try {
        const worker =
          binding.platform === "qq"
            ? await startQqWorker(binding, credentials)
            : await startWeixinWorker(binding, credentials);
        workers.set(key, worker);
        started += 1;
      } catch (error) {
        logger.warn?.(
          `native: ${binding.platform} channel not started (${error?.code ?? "error"} ${sanitizeSummary(error?.message)})`,
        );
      }
    }
    return { started, stopped: stoppedCount };
  }

  function safeReconcile() {
    if (reconciling) return reconciling;
    reconciling = reconcile().finally(() => {
      reconciling = null;
    });
    return reconciling;
  }

  return {
    async start() {
      stopped = false;
      // Do not block process startup on a platform connection; the first
      // reconcile is scheduled immediately and re-runs on its interval.
      const first = safeReconcile().catch((error) => {
        logger.warn?.(`native: initial channel reconcile failed (${error?.code ?? "error"})`);
      });
      if (reconcileIntervalMs > 0) {
        timer = setInterval(() => {
          void safeReconcile().catch(() => {});
        }, reconcileIntervalMs);
        timer.unref?.();
      }
      await first;
      return { workers: workers.size };
    },
    async reconcile() {
      return await safeReconcile();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      const current = [...workers.values()];
      workers.clear();
      const groupRunner = qqGroupRunner;
      qqGroupRunner = null;
      qqGroupRunnerPromise = null;
      qqGroupHistory.clearAll();
      await Promise.all([
        ...current.map((worker) => worker.stop().catch(() => {})),
        ...(groupRunner && typeof groupRunner.dispose === "function"
          ? [Promise.resolve().then(() => groupRunner.dispose()).catch(() => {})]
          : []),
      ]);
    },
    get size() {
      return workers.size;
    },
  };
}
