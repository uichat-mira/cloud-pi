/**
 * Feishu QR app registration (AGT-136).
 *
 * Feishu has no bot "scan to log in" like QQ / WeChat. The official SDK instead
 * exposes `registerApp()`, which opens the Feishu app-creation / authorization
 * page from a QR code, then polls until the user confirms. The result carries
 * the new app credentials (`client_id` / `client_secret`) and the scanning
 * user's `open_id`. The credentials are therefore a *product of the scan*, not
 * a prerequisite.
 *
 * This module only owns the short-lived registration task state machine:
 *
 *   pending → qr_ready → polling → success
 *                              ↘ expired / failed
 *
 * Persisting credentials and writing the account binding is delegated to
 * `onCompleted` so the binding store stays the single writer of binding
 * records. The SDK is imported lazily: creating this manager never loads the
 * Feishu SDK, and tests inject their own `registerApp`.
 */
import { randomBytes } from "node:crypto";

export const FEISHU_REGISTRATION_STATUSES = Object.freeze([
  "pending",
  "qr_ready",
  "polling",
  "success",
  "expired",
  "failed",
]);

const TERMINAL = new Set(["success", "expired", "failed"]);
const DEFAULT_TTL_MS = 10 * 60_000;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 30 * 60_000;
const DEFAULT_READY_WAIT_MS = 5_000;
const ID_PATTERN = /^[a-f0-9]{24,64}$/;

/** The app scopes / event the Cloud Pi bot actually needs after registration. */
export const FEISHU_REGISTRATION_ADDONS = Object.freeze({
  preset: true,
  scopes: {
    tenant: ["im:message:send_as_bot", "im:message:readonly"],
  },
  events: {
    items: {
      tenant: ["im.message.receive_v1"],
    },
  },
});

export const FEISHU_REGISTRATION_PRESET = Object.freeze({
  name: "Mira Cloud Pi",
  desc: "Mira Cloud Pi 助手（{user}）",
});

export class FeishuRegistrationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FeishuRegistrationError";
    this.code = code;
  }
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function sanitizeCode(value) {
  const cleaned = text(value).replace(/[^A-Za-z0-9_.:-]/g, "");
  return cleaned.slice(0, 80) || "registration_failed";
}

function resolveTtl(raw) {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_TTL_MS;
  const value = Number(String(raw).trim());
  if (!Number.isInteger(value) || value < MIN_TTL_MS || value > MAX_TTL_MS) {
    throw new FeishuRegistrationError(
      "invalid_registration_ttl",
      `CLOUD_AGENT_IM_FEISHU_REG_TTL_MS must be an integer between ${MIN_TTL_MS} and ${MAX_TTL_MS}`,
    );
  }
  return value;
}

/** Load the real SDK only when a registration actually starts. */
async function defaultRegisterApp(options) {
  const { registerApp } = await import("@larksuiteoapi/node-sdk");
  return await registerApp(options);
}

/**
 * @param {object} [options]
 * @param {(options:object)=>Promise<{client_id:string,client_secret:string,user_info?:{open_id?:string}}>} [options.registerApp]
 * @param {() => Date} [options.now]
 * @param {number} [options.ttlMs]
 * @param {number} [options.readyWaitMs] how long POST waits for the first QR URL
 * @param {(payload:{accountId:string,clientId:string,clientSecret:string,openId:string}) => Promise<unknown>} [options.onCompleted]
 * @param {{info?:Function,warn?:Function}} [options.logger]
 */
export function createFeishuRegistrationManager({
  registerApp = defaultRegisterApp,
  now = () => new Date(),
  ttlMs,
  readyWaitMs = DEFAULT_READY_WAIT_MS,
  onCompleted = null,
  logger = {},
} = {}) {
  if (typeof registerApp !== "function") {
    throw new TypeError("createFeishuRegistrationManager requires a registerApp function");
  }
  const clock = typeof now === "function" ? now : () => new Date(now);
  const ttl = resolveTtl(ttlMs);
  const tasks = new Map();
  const activeByAccount = new Map();

  function nowMs() {
    const value = clock();
    return value instanceof Date ? value.getTime() : Number(value);
  }

  function viewOf(task) {
    return {
      platform: "feishu",
      registrationId: task.id,
      status: task.status,
      qrcodeUrl: task.qrcodeUrl,
      expiresAt: task.expiresAt,
      createdAt: task.createdAt,
      remainingMs: Math.max(0, Date.parse(task.expiresAt) - nowMs()),
      ...(task.interval
        ? { pollIntervalMs: Math.min(60_000, Math.max(1_000, Number(task.interval) * 1_000)) }
        : {}),
      ...(task.error ? { error: task.error } : {}),
    };
  }

  function notify(task) {
    if (typeof task.readyResolve === "function" && task.status !== "pending") {
      const resolve = task.readyResolve;
      task.readyResolve = null;
      resolve();
    }
  }

  function finish(task, status, error) {
    if (TERMINAL.has(task.status)) return;
    task.status = status;
    task.error = error ?? null;
    task.abortController = null;
    if (task.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
    if (activeByAccount.get(task.accountId) === task.id) {
      activeByAccount.delete(task.accountId);
    }
    notify(task);
  }

  function expireIfNeeded(task) {
    if (TERMINAL.has(task.status)) return;
    if (Date.parse(task.expiresAt) <= nowMs()) {
      try {
        task.abortController?.abort();
      } catch {
        // Abort is best effort; the task is already terminal.
      }
      finish(task, "expired");
    }
  }

  function waitForReady(task) {
    if (task.status !== "pending") return Promise.resolve();
    return new Promise((resolve) => {
      task.readyResolve = resolve;
      task.readyTimer = setTimeout(() => {
        if (task.status === "pending") {
          task.readyResolve = null;
          resolve();
        }
      }, readyWaitMs);
    });
  }

  async function runTask(task, appId) {
    const controller = new AbortController();
    task.abortController = controller;
    const armExpiry = () => {
      if (task.timer) clearTimeout(task.timer);
      task.timer = setTimeout(() => {
        task.timedOut = true;
        try {
          controller.abort();
        } catch {
          // Ignore: the promise rejection path still settles the task.
        }
      }, Math.max(1, Date.parse(task.expiresAt) - nowMs()));
    };
    armExpiry();

    try {
      const updateAppId = text(appId) || null;
      const result = await registerApp({
        onQRCodeReady: (info) => {
          if (TERMINAL.has(task.status) || controller.signal.aborted) return;
          const url = text(info?.url);
          const expireIn = Number(info?.expireIn);
          if (!url) {
            finish(task, "failed", "invalid_qr_response");
            return;
          }
          const ttlFromSdk = Number.isFinite(expireIn) && expireIn > 0 ? expireIn * 1_000 : ttl;
          task.qrcodeUrl = url;
          task.expireIn = Number.isFinite(expireIn) ? expireIn : null;
          task.expiresAt = new Date(nowMs() + Math.min(ttlFromSdk, ttl)).toISOString();
          // The SDK's QR lifetime can be shorter than the task TTL; abort at the
          // real expiry so a forgotten tab cannot leave a poller running.
          armExpiry();
          if (task.status === "pending") task.status = "qr_ready";
          notify(task);
        },
        onStatusChange: (info) => {
          if (TERMINAL.has(task.status) || controller.signal.aborted) return;
          if (info?.status === "slow_down") {
            task.interval = Number(info.interval) || task.interval;
            return;
          }
          if (info?.status === "polling" && (task.status === "qr_ready" || task.status === "pending")) {
            task.status = "polling";
            notify(task);
          }
        },
        appPreset: FEISHU_REGISTRATION_PRESET,
        addons: FEISHU_REGISTRATION_ADDONS,
        // A fresh instance only creates a new app. Re-scanning an existing app
        // must be explicit (`appId`), so a user can never silently overwrite
        // another app's webhook configuration by accident.
        createOnly: !updateAppId,
        ...(updateAppId ? { appId: updateAppId } : {}),
        signal: controller.signal,
      });

      if (TERMINAL.has(task.status)) return;
      const clientId = text(result?.client_id);
      const clientSecret = text(result?.client_secret);
      const openId = text(result?.user_info?.open_id);
      if (!clientId || !clientSecret) {
        finish(task, "failed", "invalid_registration");
        return;
      }
      if (!openId) {
        // Without the scanning identity the credentials cannot be routed to an
        // account conversation; treat the registration as failed rather than
        // persist an unreachable credential pair.
        finish(task, "failed", "missing_identity");
        return;
      }
      if (typeof onCompleted === "function") {
        await onCompleted({ accountId: task.accountId, clientId, clientSecret, openId });
      }
      logger.info?.("im: feishu app registered");
      finish(task, "success");
    } catch (error) {
      if (TERMINAL.has(task.status)) return;
      if (task.timedOut || error?.name === "AbortError") {
        finish(task, "expired");
        return;
      }
      logger.warn?.(`im: feishu registration failed (${sanitizeCode(error?.code ?? error?.name)})`);
      finish(task, "failed", sanitizeCode(error?.code ?? error?.name));
    }
  }

  return {
    ttlMs: ttl,
    /**
     * Start one registration task. A second concurrent start for the same
     * account is rejected until the first reaches a terminal state.
     */
    async start({ accountId, appId } = {}) {
      if (typeof accountId !== "string" || !accountId) {
        throw new FeishuRegistrationError("invalid_account", "a valid account id is required");
      }
      const existingId = activeByAccount.get(accountId);
      if (existingId) {
        const existing = tasks.get(existingId);
        if (existing) {
          expireIfNeeded(existing);
          if (!TERMINAL.has(existing.status)) {
            throw new FeishuRegistrationError(
              "registration_in_progress",
              "this account already has a Feishu registration in progress",
            );
          }
        }
        activeByAccount.delete(accountId);
      }

      const id = randomBytes(24).toString("hex");
      const createdAt = clock().toISOString();
      const task = {
        id,
        accountId,
        status: "pending",
        qrcodeUrl: null,
        expireIn: null,
        createdAt,
        expiresAt: new Date(nowMs() + ttl).toISOString(),
        error: null,
        abortController: null,
        timer: null,
        readyTimer: null,
        readyResolve: null,
        timedOut: false,
        interval: null,
      };
      tasks.set(id, task);
      activeByAccount.set(accountId, id);
      void runTask(task, text(appId) || null);
      await waitForReady(task);
      if (task.readyTimer) {
        clearTimeout(task.readyTimer);
        task.readyTimer = null;
      }
      return viewOf(task);
    },

    /** Read one task owned by the requesting account. */
    get({ accountId, id } = {}) {
      if (typeof id !== "string" || !ID_PATTERN.test(id)) {
        throw new FeishuRegistrationError("invalid_registration", "a valid registration id is required");
      }
      const task = tasks.get(id);
      if (!task || task.accountId !== accountId) return null;
      expireIfNeeded(task);
      return viewOf(task);
    },

    /** Abort any in-flight registration for an account (called on unbind). */
    cancelAccount(accountId) {
      const id = activeByAccount.get(accountId);
      if (!id) return false;
      const task = tasks.get(id);
      if (!task) return false;
      try {
        task.abortController?.abort();
      } catch {
        // Best effort.
      }
      finish(task, "expired");
      return true;
    },
  };
}
