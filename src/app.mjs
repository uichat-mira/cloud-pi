/**
 * Cloud Agent composition root (AGT-037).
 *
 * One process owns the whole runtime: the run store, the scheduler, the
 * delivery stage, the loopback management API and the chat channels. This module
 * only *assembles* existing seams — it does not re-implement any of them:
 *
 *   config → run store → scheduler → delivery → management API → channels → tick
 *
 * Two ordering decisions are deliberate and observable:
 *
 *   - the scheduler is created (and therefore replays undelivered terminal
 *     triggers) before the channels start, but its tick loop starts *after* the
 *     channels, so a recovered delivery has a live sender;
 *   - shutdown runs in the opposite order so nothing can create new work while
 *     the process is draining.
 *
 * Every collaborator is injectable; the real defaults are imported lazily so
 * tests can assemble an app without the Pi runtime, the Feishu SDK or WeCom.
 */
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createManagementApi } from "./api/server.mjs";
import { DEFAULT_API_HOST, DEFAULT_API_PORT } from "./api/contracts.mjs";
import { createAskQuota } from "./ask/quota.mjs";
import { createAskRuntimeAdapter } from "./ask/runtime.mjs";
import { createAskStore } from "./ask/store.mjs";
import { createAskService } from "./api/ask-service.mjs";
import { createConversationService } from "./api/conversation-service.mjs";
import { createInstanceTicketAuthenticator, loadConversationAuthConfig } from "./api/instance-auth.mjs";
import { createAttachmentStore } from "./conversation/attachments.mjs";
import { createConversationStore } from "./conversation/store.mjs";
import { createMemoryStore } from "./memory/store.mjs";
import { createDeliveringScheduler } from "./delivery/scheduler.mjs";
import { createConversationDeliverySender } from "./delivery/conversation-sender.mjs";
import { createWecomResearch } from "./channels/wecom/research.mjs";
import { createWecomDeliverySender } from "./delivery/wecom-sender.mjs";
import { DELIVERY_ERROR, DeliveryError } from "./delivery/contracts.mjs";
import { resolveRunsRoot } from "./research/run-store.mjs";
import { createChatRunRecorder } from "./runs/chat-runs.mjs";
import { resolveUserPath } from "./env-file.mjs";
import { createInstanceLock } from "./channels/wecom/instance.mjs";
import { createImBindingService } from "./im/bindings.mjs";
import { createKeyedQueue } from "./keyed-queue.mjs";
import { createNativeImChannelManager } from "./im/native/channel.mjs";
import { createNativeImTransport, normalizeImTransport } from "./im/native/index.mjs";
import { createOctopBindingRunner } from "./im/octop-binding.mjs";
import { createOctopBridgeServer } from "./im/octop-bridge.mjs";
import { createOctopClient } from "./im/octop-client.mjs";
import { createOctopLifecycle } from "./im/octop-lifecycle.mjs";
import { loadOrCreateApplicationIdentity } from "./mira/application.mjs";
import { createModelRegistry } from "./models/registry.mjs";
import { createAccountScheduleService } from "./scheduler/account-service.mjs";
import { WORKSPACE_DEFAULTS, createWorkspaceStore } from "./workspace/store.mjs";

/** Environment contract of the unified entry. Values are names only. */
export const APP_ENV = Object.freeze({
  channels: "CLOUD_AGENT_CHANNELS",
  stateDir: "CLOUD_AGENT_STATE_DIR",
  runsDir: "RESEARCH_RUNS_DIR",
  apiHost: "CLOUD_AGENT_API_HOST",
  apiPort: "CLOUD_AGENT_API_PORT",
  tickIntervalMs: "CLOUD_AGENT_TICK_INTERVAL_MS",
  shutdownTimeoutMs: "CLOUD_AGENT_SHUTDOWN_TIMEOUT_MS",
  wecomSecrets: "CLOUD_AGENT_WECOM_SECRETS",
  /** QQ / WeChat QR transport: `native` (default) or `octop` (sidecar). */
  imTransport: "CLOUD_AGENT_IM_TRANSPORT",
  /**
   * Instance-level switch for conversation research tools. Enabled unless the
   * operator sets it to a false-like value; tools still come only from the
   * composition root's research tool layer.
   */
  conversationResearch: "CONVERSATION_RESEARCH_ENABLED",
  /**
   * Opt out of the "the bot must have seen this conversation" pre-check.
   * The platform enforces the same rule on its side; the pre-check only turns an
   * opaque platform rejection into a clear `session_unknown` code, but the known
   * -session registry is process-local, so a fresh process may legitimately have
   * forgotten a conversation that the platform still accepts.
   */
  wecomAllowUnknownSession: "WECOM_DELIVERY_ALLOW_UNKNOWN_SESSION",
  /** Per-account workspace quota (AGT-131). */
  workspaceMaxBytes: "CLOUD_AGENT_WORKSPACE_MAX_BYTES",
  workspaceMaxFiles: "CLOUD_AGENT_WORKSPACE_MAX_FILES",
  /**
   * Pending-write auto-approval threshold. Unset/0 keeps the safe default:
   * every workspace write requires tool approval.
   */
  workspaceWriteAutoApproveMaxBytes: "CLOUD_AGENT_WORKSPACE_WRITE_AUTO_APPROVE_MAX_BYTES",
});

export const CHANNEL_MODE = Object.freeze({
  /** Enable exactly the channels whose credentials are present. */
  AUTO: "auto",
  NONE: "none",
});

export const CHANNEL = Object.freeze({ FEISHU: "feishu", WECOM: "wecom" });

const DEFAULTS = Object.freeze({
  stateDir: join(".work", "cloud-agent"),
  apiHost: DEFAULT_API_HOST,
  apiPort: DEFAULT_API_PORT,
  tickIntervalMs: 30_000,
  shutdownTimeoutMs: 20_000,
});

const MIN_TICK_INTERVAL_MS = 250;

/** A configuration problem the operator can fix; never contains secret values. */
export class AppConfigError extends Error {
  constructor(fields, detail) {
    super(detail ?? `Cloud Agent configuration is incomplete or invalid (${fields.join(", ")})`);
    this.name = "AppConfigError";
    this.code = "app_config_error";
    this.fields = Object.freeze([...fields]);
  }
}

const present = (value) => (typeof value === "string" ? value.trim() : "");

function parsePositiveInt(name, value, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new AppConfigError([name], `${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

/** Channel credentials that mark a channel as configured. */
export function channelCredentialState(env = process.env) {
  return {
    feishu: Boolean(present(env.FEISHU_APP_ID) && present(env.FEISHU_APP_SECRET)),
    wecom: Boolean(present(env.WECOM_BOT_ID) && present(env.WECOM_BOT_SECRET)),
  };
}

/** Conversation research is on by default; only an explicit false disables it. */
export function conversationResearchEnabled(env = process.env) {
  const raw = present(env[APP_ENV.conversationResearch]).toLowerCase();
  return !["0", "false", "no", "off"].includes(raw);
}

/**
 * Resolve which channels to run.
 *
 * `auto` (default) enables exactly the channels whose credentials are present and
 * logs the reason for every omitted one; an explicit list is a contract and fails
 * closed when a credential is missing. `none` runs scheduler + delivery + API only.
 *
 * @returns {{mode: string, enabled: string[], skipped: Array<{channel:string, reason:string}>}}
 */
export function selectChannels(env = process.env) {
  const raw = present(env[APP_ENV.channels]).toLowerCase();
  const credentials = channelCredentialState(env);
  const known = [CHANNEL.FEISHU, CHANNEL.WECOM];

  if (raw === CHANNEL_MODE.NONE) {
    return { mode: CHANNEL_MODE.NONE, enabled: [], skipped: known.map((channel) => ({ channel, reason: "disabled_by_config" })) };
  }
  if (!raw || raw === CHANNEL_MODE.AUTO) {
    const enabled = known.filter((channel) => credentials[channel]);
    const skipped = known
      .filter((channel) => !credentials[channel])
      .map((channel) => ({ channel, reason: "credentials_missing" }));
    return { mode: CHANNEL_MODE.AUTO, enabled, skipped };
  }

  const requested = raw
    .split(/[\s,;]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const unknown = requested.filter((entry) => !known.includes(entry));
  if (unknown.length > 0) {
    throw new AppConfigError(
      [APP_ENV.channels],
      `${APP_ENV.channels} contains unknown channel(s): ${unknown.join(", ")} (allowed: ${known.join(", ")}, ${CHANNEL_MODE.AUTO}, ${CHANNEL_MODE.NONE})`,
    );
  }
  const missing = requested.filter((channel) => !credentials[channel]);
  if (missing.length > 0) {
    throw new AppConfigError(
      [APP_ENV.channels, ...missing.map((channel) => (channel === CHANNEL.FEISHU ? "FEISHU_APP_ID/FEISHU_APP_SECRET" : "WECOM_BOT_ID/WECOM_BOT_SECRET"))],
      `${APP_ENV.channels}=${raw}: missing credentials for ${missing.join(", ")}`,
    );
  }
  return { mode: raw, enabled: known.filter((channel) => requested.includes(channel)), skipped: [] };
}

/**
 * Validate and normalize the unified entry configuration.
 *
 * @param {Record<string,string|undefined>} [env]
 * @param {{baseDir?: string}} [options]
 */
export function loadAppConfig(env = process.env, { baseDir = process.cwd() } = {}) {
  const channels = selectChannels(env);
  const stateDir = resolve(baseDir, present(env[APP_ENV.stateDir]) || DEFAULTS.stateDir);
  const runsDir = resolveRunsRoot({
    rootDir: present(env[APP_ENV.runsDir]) || undefined,
    env: {},
  });
  const apiPort = parsePositiveInt(`${APP_ENV.apiPort}`, env[APP_ENV.apiPort], { min: 0, max: 65535 }) ?? DEFAULTS.apiPort;
  const tickIntervalMs =
    parsePositiveInt(`${APP_ENV.tickIntervalMs}`, env[APP_ENV.tickIntervalMs], { min: MIN_TICK_INTERVAL_MS }) ??
    DEFAULTS.tickIntervalMs;
  const shutdownTimeoutMs =
    parsePositiveInt(`${APP_ENV.shutdownTimeoutMs}`, env[APP_ENV.shutdownTimeoutMs], { min: 100 }) ??
    DEFAULTS.shutdownTimeoutMs;
  const apiHost = present(env[APP_ENV.apiHost]) || DEFAULTS.apiHost;
  const wecomSecretsPath = resolveUserPath(env[APP_ENV.wecomSecrets], baseDir);
  const workspace = {
    maxTotalBytes:
      parsePositiveInt(APP_ENV.workspaceMaxBytes, env[APP_ENV.workspaceMaxBytes], { min: 1 }) ??
      WORKSPACE_DEFAULTS.maxTotalBytes,
    maxFiles:
      parsePositiveInt(APP_ENV.workspaceMaxFiles, env[APP_ENV.workspaceMaxFiles], { min: 1 }) ??
      WORKSPACE_DEFAULTS.maxFiles,
    writeAutoApproveMaxBytes:
      parsePositiveInt(APP_ENV.workspaceWriteAutoApproveMaxBytes, env[APP_ENV.workspaceWriteAutoApproveMaxBytes], {
        min: 0,
      }) ?? 0,
  };

  return {
    channels,
    stateDir,
    runsDir,
    api: { host: apiHost, port: apiPort },
    tickIntervalMs,
    shutdownTimeoutMs,
    wecomSecretsPath,
    workspace,
    pid: process.pid,
  };
}

/** Real collaborators. Imported lazily so tests never load a platform SDK. */
export const defaultAppDeps = {
  createLock: createInstanceLock,
  createDeliveringScheduler,
  createManagementApi,
  createChatRunRecorder,
  createAskStore,
  createAskQuota,
  createAskService,
  createAskRuntime: createAskRuntimeAdapter,
  createConversationStore,
  createAttachmentStore,
  createMemoryStore,
  createConversationService,
  createWorkspaceStore,
  createModelRegistry,
  createImBindingService,
  createNativeImTransport,
  createNativeImChannelManager,
  createOctopClient,
  createOctopLifecycle,
  createOctopBindingRunner,
  createOctopBridgeServer,
  createInstanceTicketAuthenticator,
  loadConversationAuthConfig,
  async loadResearchDeps({ runsDir, env, log }) {
    const [{ loadAgentRuntimePort }, searchModule, readModule, { generateRunId }] = await Promise.all([
      import("./research/port.mjs"),
      import("./research/tools/search.mjs"),
      import("./research/tools/read-page.mjs"),
      import("./research/execute.mjs"),
    ]);
    const runtimePort = await loadAgentRuntimePort({ moduleSpecifier: env.AGENT_RUNTIME_MODULE, env });
    const toolLayer = {
      tools: [searchModule.createWebSearchTool({}), readModule.createReadPageTool({})],
    };
    log({ level: "info", event: "cloud_agent_research_ready", runsDir });
    return { runtimePort, toolLayer, rootDir: runsDir, env, logger: { info: () => {}, warn: () => {} }, generateRunId };
  },
  async startFeishu(options) {
    const { startFeishuService } = await import("./channels/feishu/service.mjs");
    return await startFeishuService(options);
  },
  async startWecom({ env, log, chatRuns, generateRunId, stateDir, runResearch }) {
    const { createWecomService } = await import("./channels/wecom/service.mjs");
    const service = createWecomService({ env, log, chatRuns, generateRunId, stateDir, runResearch });
    await service.start();
    return service;
  },
};

function logError(log, event, error, extra = {}) {
  log({
    level: "error",
    event,
    code: String(error?.code ?? error?.name ?? "error"),
    message: String(error?.message ?? error).slice(0, 300),
    fields: Array.isArray(error?.fields) ? error.fields : undefined,
    ...extra,
  });
}

function withTimeout(promise, timeoutMs, code) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${code} after ${timeoutMs}ms`), { code })), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Create the unified runtime.
 *
 * @param {object} [options]
 * @param {Record<string,string|undefined>} [options.env]
 * @param {Function} [options.log] JSON-line logger
 * @param {() => Date} [options.now]
 * @param {string} [options.baseDir]
 * @param {object} [options.config] injected config (tests)
 * @param {object} [options.deps] collaborator injection (tests)
 */
export function createCloudAgentApp({ env = process.env, log = () => {}, now = () => new Date(), baseDir = process.cwd(), config, deps = {} } = {}) {
  const collaborators = { ...defaultAppDeps, ...deps };
  const appConfig = config ?? loadAppConfig(env, { baseDir });
  // Injected test configs may predate the workspace card; keep the safe defaults.
  const workspaceConfig = {
    maxTotalBytes: WORKSPACE_DEFAULTS.maxTotalBytes,
    maxFiles: WORKSPACE_DEFAULTS.maxFiles,
    writeAutoApproveMaxBytes: 0,
    ...(appConfig.workspace ?? {}),
  };
  const allowUnknownWecomSession = ["1", "true", "yes"].includes(
    present(env[APP_ENV.wecomAllowUnknownSession]).toLowerCase(),
  );

  let phase = "idle";
  let started = false;
  let stopped = false;
  let lock = null;
  let delivering = null;
  let api = null;
  let chatRuns = null;
  const channels = {};
  let feishuSender = null;
  const feishuChanges = createKeyedQueue();
  let feishuQrOwner = null;
  let pendingFeishu = null;
  /** Account-bound Feishu private chat (AGT-129); always present in production. */
  let imBindings = null;
  /** Optional octop-gateway QR sidecar client + inbound bridge (AGT-133). */
  let octopClient = null;
  let octopBridge = null;
  /** Native Node QQ/WeChat transport + private-chat runtime (AGT-138). */
  let nativeTransport = null;
  let nativeChannels = null;
  let imTransportMode = "native";
  let conversation = null;
  let conversationStore = null;
  let accountSchedules = null;
  let askService = null;
  /** Lazily bound WeCom delivery sender: the channel starts after the coordinator. */
  let wecomDelivery = null;
  /** Lazily bound account-conversation sender: the store is created after the coordinator. */
  let conversationDelivery = null;

  const describe = () => ({
    stateDir: appConfig.stateDir,
    runsDir: appConfig.runsDir,
    pid: appConfig.pid,
    phase,
    channels: {
      mode: appConfig.channels.mode,
      enabled: appConfig.channels.enabled,
      skipped: appConfig.channels.skipped.filter(({ channel }) => !channels[channel]),
      running: Object.keys(channels),
    },
    api: api?.address ? { url: api.address.url, host: api.address.host, port: api.address.port } : null,
    scheduler: { tickIntervalMs: appConfig.tickIntervalMs, schedules: delivering ? delivering.scheduler.listSchedules().length : 0 },
    delivery: {
      enabled: Boolean(delivering),
      feishuSender: Boolean(feishuSender),
      wecomSender: Boolean(channels[CHANNEL.WECOM]),
    },
    octop: {
      sidecarConfigured: Boolean(octopClient),
      bridge: octopBridge?.address ?? null,
    },
    im: {
      transport: imTransportMode,
      nativeChannels: nativeChannels?.size ?? 0,
    },
  });

  /**
   * The WeCom half of the delivery stage.
   *
   * Resolved per send, not at startup: the coordinator is built before the
   * channels, and a schedule may legitimately be triggered while WeCom is down —
   * that must become a recorded `channel_unavailable`, not a crash.
   */
  function wecomDeliverySender() {
    const service = channels[CHANNEL.WECOM];
    if (!service) {
      throw new DeliveryError(
        DELIVERY_ERROR.CHANNEL_UNAVAILABLE,
        "the wecom channel is not running in this process; a WeCom target cannot be pushed",
      );
    }
    if (!wecomDelivery || wecomDelivery.service !== service) {
      const sender = createWecomDeliverySender({
        send: (input) => service.transport.send(input),
        sessions: service.sessions,
        requireKnownSession: !allowUnknownWecomSession,
        logger: {},
      });
      wecomDelivery = { service, ...sender };
    }
    return wecomDelivery;
  }

  function conversationDeliverySender() {
    if (!conversationStore) {
      throw new DeliveryError(
        DELIVERY_ERROR.CHANNEL_UNAVAILABLE,
        "conversation delivery is not ready in this process",
      );
    }
    if (!conversationDelivery) {
      conversationDelivery = createConversationDeliverySender({ conversationStore });
    }
    return conversationDelivery;
  }

  function setPhase(next) {
    phase = next;
    log({ level: "info", event: "cloud_agent_phase", phase: next });
  }

  async function stopFeishu(service) {
    try {
      await service.stop();
    } catch {
      log({ level: "warn", event: "feishu_stop_failed" });
    }
  }

  async function disconnectFeishu() {
    const service = channels[CHANNEL.FEISHU];
    delete channels[CHANNEL.FEISHU];
    feishuSender = null;
    feishuQrOwner = null;
    if (service) await stopFeishu(service);
  }

  // The SDK can finish opening a socket after an unbind, replacement or
  // shutdown. Release the queue immediately and dispose of any late result.
  async function connectFeishuQr(options, accountId) {
    const cancelled = Promise.withResolvers();
    const controller = new AbortController();
    pendingFeishu = {
      accountId,
      cancel() {
        controller.abort();
        cancelled.resolve(null);
      },
    };
    const opening = Promise.resolve().then(() => collaborators.startFeishu({ ...options, signal: controller.signal }));
    let service;
    try {
      service = await withTimeout(Promise.race([opening, cancelled.promise]), 30_000, "feishu_connect_timeout");
      return controller.signal.aborted ? null : service;
    } finally {
      pendingFeishu = null;
      if (!service || controller.signal.aborted) {
        controller.abort();
        void opening.then(stopFeishu, () => {});
      }
    }
  }

  async function startFeishuChannel(channelEnv, reason = "configured", owner = null) {
    if (stopped) return;
    const options = {
      env: channelEnv,
      log,
      chatRuns,
      generateRunId: collaborators.generateRunId,
      imBindings,
      conversation,
      ask: askService,
      publicOrigin: present(channelEnv.CLOUD_AGENT_PUBLIC_ORIGIN) || undefined,
    };
    const service = owner ? await connectFeishuQr(options, owner) : await collaborators.startFeishu(options);
    if (!service) return;
    if (stopped) return stopFeishu(service);
    channels[CHANNEL.FEISHU] = service;
    feishuQrOwner = owner;
    // Delivery sends through the channel's own client: no second WebSocket and
    // no second credential source.
    feishuSender = (request) => service.transport.send(request);
    log({ level: "info", event: "cloud_agent_channel_started", channel: CHANNEL.FEISHU, reason, ...service.summary });
    return service;
  }

  // Registration and cold start share a single socket. Resolve the current
  // selection inside the queue so stale callbacks cannot replace a newer app.
  function startRegisteredFeishu(reason) {
    if (reason === "qr_registration") pendingFeishu?.cancel();
    return feishuChanges.run(CHANNEL.FEISHU, async () => {
      if (stopped || (reason === "qr_restore" && channels[CHANNEL.FEISHU])) return;
      try {
        let selected = await imBindings.getFeishuConnection();
        if (selected && channels[CHANNEL.FEISHU]) {
          await disconnectFeishu();
          // An unbind or a newer scan can commit while the old channel drains.
          selected = await imBindings.getFeishuConnection();
        }
        if (!selected) {
          log({ level: "info", event: "feishu_restore_skipped", reason: "no_selected_registration" });
          return;
        }
        await startFeishuChannel({
          ...env,
          FEISHU_APP_ID: selected.appId,
          FEISHU_APP_SECRET: selected.appSecret,
          FEISHU_BOT_OPEN_ID: undefined,
        }, reason, selected.accountId);
      } catch (error) {
        // SDK errors can contain credentials. Keep the binding for the next
        // attempt without taking the API or the other channels down.
        log({ level: "warn", event: "feishu_restore_failed", reason,
          cause: error?.code === "ambiguous_registration" ? "ambiguous_registration" : "connection_unavailable" });
      }
    });
  }

  async function startChannels(researchDeps) {
    const enabled = appConfig.channels.enabled;
    if (enabled.includes(CHANNEL.FEISHU)) {
      await feishuChanges.run(CHANNEL.FEISHU, () => startFeishuChannel(env));
    } else if ([CHANNEL_MODE.AUTO, CHANNEL_MODE.NONE].includes(appConfig.channels.mode)) {
      // "none" skips process-level credentials. Account QR apps, like native
      // QQ/WeChat, are enabled by the user's binding instead.
      await withTimeout(startRegisteredFeishu("qr_restore"), 5_000, "feishu_restore_pending")
        .catch(() => log({ level: "warn", event: "feishu_restore_pending" }));
    }
    if (enabled.includes(CHANNEL.WECOM)) {
      channels.wecom = await collaborators.startWecom({
        env,
        log,
        chatRuns,
        generateRunId: collaborators.generateRunId,
        stateDir: join(appConfig.stateDir, "wecom"),
        runResearch: createWecomResearch({ researchDeps, rootDir: appConfig.runsDir, log }),
      });
      log({ level: "info", event: "cloud_agent_channel_started", channel: CHANNEL.WECOM, config: channels.wecom.describe?.().config });
    }
    for (const skipped of appConfig.channels.skipped) {
      if (channels[skipped.channel]) continue;
      log({ level: "info", event: "cloud_agent_channel_skipped", channel: skipped.channel, reason: skipped.reason });
    }
  }

  async function start() {
    if (started) throw new AppConfigError([], "this Cloud Agent instance is already started");
    started = true;
    setPhase("config");

    // 1. run store: fail before any channel connects if the artifact root is not
    // writable.
    chatRuns = collaborators.createChatRunRecorder({ rootDir: appConfig.runsDir, env, now, log });
    await mkdir(appConfig.runsDir, { recursive: true });

    // 2. single instance guard on the shared state directory.
    lock = collaborators.createLock({ dir: appConfig.stateDir, pid: appConfig.pid });
    const lockResult = lock.acquire();
    log({
      level: "info",
      event: "cloud_agent_lock_acquired",
      path: lockResult.file,
      recoveredStale: lockResult.recoveredStale || undefined,
    });

    try {
      // 2b. public application identity. Generated once, then reused on every
      // restart so the registered APP_ID cannot silently change.
      const applicationIdentity = await loadOrCreateApplicationIdentity({
        stateDir: appConfig.stateDir,
        env,
        logger: {
          warn: (message) => log({ level: "warn", event: "cloud_agent_application_identity_warning", message }),
        },
      });
      log({
        level: "info",
        event: "cloud_agent_application_identity",
        appId: applicationIdentity.appId,
        created: applicationIdentity.created,
        permissionTightened: applicationIdentity.permissionTightened || undefined,
      });

      // 3. scheduler + 4. delivery stage, in one existing composition root.
      setPhase("scheduler");
      const researchDeps = await collaborators.loadResearchDeps({
        runsDir: appConfig.runsDir,
        env,
        log,
        chatRuns,
      });
      const modelRegistry = collaborators.createModelRegistry({ env, stateDir: appConfig.stateDir });
      log({
        level: "info",
        event: "cloud_agent_models_ready",
        ...(typeof modelRegistry?.describe === "function" ? modelRegistry.describe() : {}),
      });
      const generateRunId = collaborators.generateRunId ?? researchDeps.generateRunId;
      collaborators.generateRunId = generateRunId;
      delivering = await collaborators.createDeliveringScheduler({
        // start() reconciles after both the conversation store and channels
        // are ready. A premature attempt could persist a terminal failure.
        reconcileOnCreate: false,
        schedulerOptions: {
          stateDir: join(appConfig.stateDir, "scheduler"),
          env,
          now,
          researchDeps,
          // Legacy owner-only schedules (written before accounts existed) stay
          // visible to the configured owner account; new records always carry
          // an explicit accountId.
          defaultAccountId: present(env.CLOUD_AGENT_OWNER_ACCOUNT_ID) || "owner",
          logger: { info: () => {}, warn: () => {} },
        },
        delivery: {
          stateDir: join(appConfig.stateDir, "delivery"),
          env,
          now,
          researchRunsDir: appConfig.runsDir,
          // Feishu targets go through the Feishu channel's own client; WeCom
          // targets go through the WeCom channel's transport. Neither id space
          // can reach the other platform's sender.
          sendMessage: async (request) => {
            if (!feishuSender) {
              throw new DeliveryError(
                DELIVERY_ERROR.CHANNEL_UNAVAILABLE,
                "the feishu channel is not running in this process; a Feishu target cannot be pushed",
              );
            }
            return await feishuSender(request);
          },
          senders: {
            // `async` so a missing channel is a rejected promise, not a
            // synchronous throw from inside the delivery loop.
            wecom_user: async (request) => wecomDeliverySender().senders.wecom_user(request),
            wecom_chat: async (request) => wecomDeliverySender().senders.wecom_chat(request),
            conversation: async (request) => conversationDeliverySender()(request),
          },
          log,
        },
        log,
      });
      setPhase("delivery");

      // 4b. Ask seams. The event store and quota live under the shared state
      // dir; the runtime is the same Agent Runtime port constructed above, only
      // adapted to the single-turn Ask interface. No second provider client.
      const askStore = collaborators.createAskStore({ stateDir: appConfig.stateDir, env, now });
      // A run interrupted by a restart becomes a terminal `error` instead of a
      // permanently "running" conversation that rejects every new turn.
      if (typeof askStore?.recoverInterruptedRuns === "function") {
        const recoveredRuns = await askStore.recoverInterruptedRuns();
        if (recoveredRuns.length > 0) {
          log({ level: "warn", event: "cloud_agent_ask_runs_recovered", count: recoveredRuns.length });
        }
      }
      const askQuota = collaborators.createAskQuota({ stateDir: appConfig.stateDir, env, now });
      const askRuntime = collaborators.createAskRuntime({ runtimePort: researchDeps.runtimePort });
      // One Ask service instance owns execution, listeners and terminal hooks;
      // both the HTTP ask routes and conversation turns share it so live SSE
      // deltas reach subscribers no matter which entry created the run.
      askService = collaborators.createAskService({
        store: askStore,
        runtime: askRuntime,
        now,
        quota: askQuota,
        logger: { info: () => {}, warn: () => {} },
      });

      // 4c. Conversations and cross-session memory. The short-ticket verifier
      // pins issuer + APP_ID + serviceId + resource; conversation endpoints never
      // accept a bare Cloud Session. The ask service remains the single execution
      // and SSE path for every turn.
      conversationStore = collaborators.createConversationStore({
        stateDir: appConfig.stateDir,
        env,
        now,
      });
      const memoryStore = collaborators.createMemoryStore({ stateDir: appConfig.stateDir, env, now });
      const attachmentStore = collaborators.createAttachmentStore({ stateDir: appConfig.stateDir, env, now });
      const workspaceStore = collaborators.createWorkspaceStore({
        stateDir: appConfig.stateDir,
        env,
        now,
        maxTotalBytes: workspaceConfig.maxTotalBytes,
        maxFiles: workspaceConfig.maxFiles,
      });
      accountSchedules = createAccountScheduleService({
        scheduler: delivering.scheduler,
        conversation: () => conversation,
        now,
      });
      conversation = collaborators.createConversationService({
        conversationStore,
        memoryStore,
        ask: askService,
        now,
        contextOptions: {},
        modelRegistry,
        attachmentStore,
        workspaceStore,
        workspaceApproval: {
          autoApproveMaxBytes: workspaceConfig.writeAutoApproveMaxBytes,
        },
        schedules: accountSchedules,
        // Tool set is decided here and never by the client. The same read-only
        // search/page definitions the research path uses are wrapped per turn.
        research: {
          enabled: conversationResearchEnabled(env),
          tools: Array.isArray(researchDeps?.toolLayer?.tools) ? researchDeps.toolLayer.tools : [],
        },
        logger: { warn: () => {} },
      });
      // Account-scoped IM bindings (AGT-129). Durable under the shared state
      // directory, so a restart keeps both the binding and its conversation.
      imTransportMode = normalizeImTransport(present(env[APP_ENV.imTransport]) || "native");
      const octopUrl = present(env.CLOUD_AGENT_OCTOP_URL);
      const octopSecret = present(env.CLOUD_AGENT_OCTOP_SECRET);
      let octopLifecycle = null;
      if (imTransportMode === "native") {
        nativeTransport = collaborators.createNativeImTransport({ env, logger: { warn: () => {} } });
      }
      if (imTransportMode === "octop" && octopUrl) {
        if (octopSecret.length < 16) {
          throw new AppConfigError(
            ["CLOUD_AGENT_OCTOP_SECRET"],
            "CLOUD_AGENT_OCTOP_URL requires CLOUD_AGENT_OCTOP_SECRET (at least 16 characters)",
          );
        }
        octopClient = collaborators.createOctopClient({
          baseUrl: octopUrl,
          secret: octopSecret,
          logger: { warn: (message) => log({ level: "warn", event: "cloud_agent_octop_client", detail: message }) },
        });
        octopLifecycle = collaborators.createOctopLifecycle({
          unit: present(env.CLOUD_AGENT_OCTOP_UNIT) || "cloud-pi-octop-gateway",
          markerPath: present(env.CLOUD_AGENT_OCTOP_WAKE_FILE) || "/var/lib/cloud-pi/state/im/octop-sidecar.wake",
          logger: { warn: (message) => log({ level: "warn", event: "cloud_agent_octop_lifecycle", detail: message }) },
        });
      }
      imBindings = collaborators.createImBindingService({
        stateDir: appConfig.stateDir,
        env,
        now,
        transport: imTransportMode,
        nativeTransport,
        publicOrigin: present(env.CLOUD_AGENT_PUBLIC_ORIGIN) || undefined,
        feishuAppId: present(env.FEISHU_APP_ID) || undefined,
        octopClient,
        octopLifecycle,
        // A QR binding appearing or disappearing must not wait for the next
        // reconcile interval before the native private-chat channel reacts.
        onQrBindingChanged: () => nativeChannels?.reconcile(),
        onFeishuActivated: () => startRegisteredFeishu("qr_registration"),
        onFeishuUnbound: (accountId) => {
          if (pendingFeishu?.accountId === accountId) pendingFeishu.cancel();
          return feishuChanges.run(CHANNEL.FEISHU, async () => {
            if (!stopped && feishuQrOwner === accountId) await disconnectFeishu();
          });
        },
        logger: { info: () => {}, warn: () => {} },
      });
      const conversationAuthConfig = collaborators.loadConversationAuthConfig(env, {
        // The registered APP_ID is operator configuration (same env name MCP
        // already uses); the generated identity is only the local fallback.
        appId:
          (typeof env.CLOUD_AGENT_APP_ID === "string" && env.CLOUD_AGENT_APP_ID.trim()) ||
          applicationIdentity.appId,
        publicOrigin: undefined,
      });
      const instanceAuth = collaborators.createInstanceTicketAuthenticator({
        config: conversationAuthConfig,
        logger: { warn: () => {} },
      });

      // 5. loopback management API.
      setPhase("api");
      api = collaborators.createManagementApi({
        deliveringScheduler: delivering,
        runsDir: appConfig.runsDir,
        env,
        host: appConfig.api.host,
        port: appConfig.api.port,
        logger: { info: () => {}, warn: () => {} },
        shutdownTimeoutMs: appConfig.shutdownTimeoutMs,
        askService,
        conversation,
        instanceAuth,
        imBindings,
        accountSchedules,
        ownerAccountId: present(env.CLOUD_AGENT_OWNER_ACCOUNT_ID) || undefined,
        stateDir: appConfig.stateDir,
        applicationIdentity,
      });
      await api.start();

      // 5b. octop-gateway inbound bridge (AGT-133). It is a separate loopback
      // listener, signed with the same local secret the sidecar uses, so IM
      // messages never arrive through the public owner gateway.
      if (imTransportMode === "octop" && octopClient) {
        const bridgeHost = present(env.CLOUD_AGENT_OCTOP_BRIDGE_HOST) || "127.0.0.1";
        const bridgePort =
          parsePositiveInt("CLOUD_AGENT_OCTOP_BRIDGE_PORT", env.CLOUD_AGENT_OCTOP_BRIDGE_PORT, {
            min: 0,
            max: 65535,
          }) ?? 8794;
        const runner = collaborators.createOctopBindingRunner({
          bindings: imBindings,
          conversation,
          ask: askService,
          publicOrigin: present(env.CLOUD_AGENT_PUBLIC_ORIGIN) || undefined,
          log: (record) => log({ level: record.level ?? "info", event: record.event, code: record.code }),
        });
        octopBridge = collaborators.createOctopBridgeServer({
          runner,
          bindings: imBindings,
          secret: octopSecret,
          host: bridgeHost,
          port: bridgePort,
          logger: {
            info: (message) => log({ level: "info", event: "cloud_agent_octop_bridge", detail: message }),
            warn: (message) => log({ level: "warn", event: "cloud_agent_octop_bridge", detail: message }),
          },
        });
        await octopBridge.start();
      }

      // 5c. native QQ/WeChat private-chat runtime (AGT-138). No Python process
      // is started: the official QQ SDK and the iLink HTTP API run in-process.
      if (imTransportMode === "native") {
        nativeChannels = collaborators.createNativeImChannelManager({
          bindings: imBindings,
          conversation,
          ask: askService,
          env,
          generateRunId: collaborators.generateRunId,
          logger: { warn: (detail) => log({ level: "warn", event: "cloud_agent_native_im", detail }) },
        });
        await nativeChannels.start();
      }

      // 6. channels, then the tick loop so recovered deliveries have a sender.
      setPhase("channels");
      await startChannels(researchDeps);

      setPhase("scheduler_tick");
      await delivering.scheduler.start({ tickIntervalMs: appConfig.tickIntervalMs });
      setPhase("running");
    } catch (error) {
      logError(log, "cloud_agent_start_failed", error, { phase });
      await stop({ reason: "start_failed" }).catch(() => {});
      throw error;
    }

    const summary = describe();
    log({ level: "info", event: "cloud_agent_started", ...summary });
    return summary;
  }

  /**
   * Graceful shutdown: stop accepting work, drain, then close the API and release
   * the lock. Returns the drain verdict so the process entry can pick an exit code.
   */
  async function stop({ reason = "signal", timeoutMs = appConfig.shutdownTimeoutMs } = {}) {
    if (stopped || !started) return { drained: true, reason, alreadyStopped: true };
    stopped = true;
    pendingFeishu?.cancel();
    setPhase("stopping");
    log({ level: "info", event: "cloud_agent_stopping", reason, timeoutMs });

    const channelDrained = {};
    // 0. stop IM inbound paths first: no new IM message may create work.
    if (nativeChannels) {
      try {
        await withTimeout(Promise.resolve(nativeChannels.stop()), timeoutMs, "native_im_stop_timeout");
      } catch (error) {
        logError(log, "cloud_agent_native_im_stop_failed", error);
      }
      nativeChannels = null;
    }
    if (octopBridge) {
      try {
        await withTimeout(Promise.resolve(octopBridge.stop()), timeoutMs, "octop_bridge_stop_timeout");
      } catch (error) {
        logError(log, "cloud_agent_octop_bridge_stop_failed", error);
      }
      octopBridge = null;
    }
    // 1. channels first: no new inbound message may create work from here on.
    for (const [name, service] of Object.entries(channels)) {
      try {
        const result = await withTimeout(Promise.resolve(service.stop({ timeoutMs })), timeoutMs, "channel_drain_timeout");
        channelDrained[name] = result?.drained ?? result?.stopped ?? true;
      } catch (error) {
        channelDrained[name] = false;
        logError(log, "cloud_agent_channel_drain_failed", error, { channel: name });
      }
    }

    // 2. scheduler: stop the tick, let an in-flight run finish, then cancel.
    let schedulerDrained = true;
    if (delivering) {
      try {
        await withTimeout(
          (async () => {
            await delivering.scheduler.stop({ abortActive: false });
            await delivering.scheduler.settle();
          })(),
          timeoutMs,
          "scheduler_drain_timeout",
        );
      } catch (error) {
        schedulerDrained = false;
        logError(log, "cloud_agent_scheduler_drain_failed", error);
        delivering.scheduler.cancelAll?.("shutdown timeout");
        // The cancellation itself must be bounded too: a run that ignores its
        // abort signal must not keep the process from exiting.
        await withTimeout(
          Promise.resolve(delivering.scheduler.settle?.() ?? null).catch(() => {}),
          1_000,
          "scheduler_settle_timeout",
        ).catch(() => {});
      }
    }

    // 3. API last: it stays queryable while the rest drains.
    let apiStopped = true;
    if (api) {
      try {
        await withTimeout(Promise.resolve(api.stop()), timeoutMs, "api_stop_timeout");
      } catch (error) {
        apiStopped = false;
        logError(log, "cloud_agent_api_stop_failed", error);
      }
    }

    lock?.release?.();
    setPhase("stopped");

    const drained =
      Object.values(channelDrained).every((value) => value !== false) && schedulerDrained && apiStopped;
    const result = { drained, reason, channels: channelDrained, schedulerDrained, apiStopped };
    log({ level: "info", event: "cloud_agent_stopped", ...result });
    return result;
  }

  return {
    config: appConfig,
    start,
    stop,
    describe,
    get scheduler() {
      return delivering?.scheduler ?? null;
    },
    get coordinator() {
      return delivering?.coordinator ?? null;
    },
    get getRunDelivery() {
      return delivering?.getRunDelivery ?? null;
    },
    get api() {
      return api;
    },
    get channels() {
      return channels;
    },
    get phase() {
      return phase;
    },
  };
}
