/**
 * HTTP server plumbing for the local management API.
 *
 * Built on `node:http` only. The server:
 *
 * - refuses every non-loopback bind before a socket exists (see `policy.mjs`);
 * - parses a small JSON body with a hard size cap;
 * - returns the versioned JSON envelope produced by `router.mjs`;
 * - logs only method, route template, status, duration and request id — never
 *   bodies, headers, query values or error messages;
 * - on stop, stops accepting new connections, drains in-flight requests for a
 *   bounded time, then force-closes the remaining sockets.
 */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { API_ERROR, API_LIMITS, ApiError, DEFAULT_API_HOST, DEFAULT_API_PORT, apiErrorRecord } from "./contracts.mjs";
import { createApiController } from "./controller.mjs";
import { ASK_LIMITS, createAskService } from "./ask-service.mjs";
import { MCP_DEFAULTS, loadMcpConfig } from "../mcp/config.mjs";
import { createMcpService } from "../mcp/server.mjs";
import { ATTACHMENT_LIMITS } from "../conversation/attachments.mjs";
import {
  APPLICATION_CLIENT_IP_HEADER,
  APPLICATION_LIMITS,
  MIRA_APPLICATION_MANIFEST_PATH,
  MIRA_REGISTRATION_VERIFY_PATH,
  createMiraApplicationService,
  loadOrCreateApplicationIdentity,
} from "../mira/application.mjs";
import { OAUTH_PATHS, OAUTH_SESSION_COOKIE, createMiraOAuthService, readCookie } from "../mira/oauth.mjs";
import { formatListenAddress, normalizeApiHost, normalizeApiPort } from "./policy.mjs";
import { createApiRouter } from "./router.mjs";
import { WEB_PATHS, createWebUiService } from "./web.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function contentTypeIsJson(value) {
  return typeof value === "string" && /^application\/json\b/i.test(value.trim());
}

/**
 * Read a bounded JSON control body.
 *
 * @returns {Promise<unknown>} `undefined` when the request has no body
 */
async function readJsonBody(req, maxBodyBytes) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    throw new ApiError(API_ERROR.PAYLOAD_TOO_LARGE, `request body must not exceed ${maxBodyBytes} bytes`);
  }

  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBodyBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(chunk);
  }
  if (tooLarge) {
    throw new ApiError(API_ERROR.PAYLOAD_TOO_LARGE, `request body must not exceed ${maxBodyBytes} bytes`);
  }
  if (total === 0) return undefined;
  if (!contentTypeIsJson(req.headers["content-type"])) {
    throw new ApiError(API_ERROR.UNSUPPORTED_MEDIA_TYPE, "request body must be application/json");
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(API_ERROR.INVALID_REQUEST, "request body is not valid JSON");
  }
}

/**
 * Read a bounded raw request body (multipart upload). The bytes are never
 * decoded as JSON and never logged.
 */
async function readRawBody(req, maxBodyBytes) {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    throw new ApiError(API_ERROR.PAYLOAD_TOO_LARGE, `request body must not exceed ${maxBodyBytes} bytes`);
  }
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBodyBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(chunk);
  }
  if (tooLarge) {
    throw new ApiError(API_ERROR.PAYLOAD_TOO_LARGE, `request body must not exceed ${maxBodyBytes} bytes`);
  }
  return total === 0 ? undefined : Buffer.concat(chunks);
}

/**
 * Create one local management API instance bound to an existing scheduler.
 *
 * @param {object} options
 * @param {object} options.scheduler `createScheduler()` instance
 * @param {string} [options.runsDir] research run root (AGT-028 resolves the default)
 * @param {Record<string,string>} [options.env]
 * @param {string} [options.host] must be 127.0.0.1 or ::1
 * @param {number} [options.port] 0 asks the OS for an ephemeral port
 * @param {object} [options.logger] `{ info?, warn? }`, observation only
 * @param {number} [options.shutdownTimeoutMs]
 * @param {() => Date} [options.now]
 * @param {object} [options.askService] prebuilt Ask service (tests/composition)
 * @param {object} [options.askStore] AGT-102 event log / state machine
 * @param {object} [options.askRuntime] AGT-027 runtime used to execute asks
 * @param {string} [options.askAccountId] direct-call default account (test seam)
 * @param {boolean} [options.askRequireAccountHeader] require `x-cloud-account-id`
 * @param {number} [options.askDetachGraceMs]
 * @param {number} [options.askHeartbeatMs]
 * @param {number} [options.askIdempotencyWindowMs]
 * @param {object|false} [options.askQuota] AGT-105 admission quota (durable when built with stateDir)
 * @param {object} [options.conversation] prebuilt conversation/memory service (AGT-117)
 * @param {object} [options.instanceAuth] instance short-ticket authenticator (AGT-117)
 * @param {string} [options.ownerAccountId] maintainer account for model administration
 * @param {object} [options.mcp] prebuilt MCP service (tests/composition)
 * @param {object} [options.application] prebuilt public application service
 * @param {object} [options.applicationIdentity] loaded instance identity
 * @param {string} [options.stateDir] identity root when no identity is injected
 * @param {string} [options.publicOrigin] application origin for the manifest
 * @param {() => number|Date} [options.applicationNow] rate-limit clock seam
 * @param {object} [options.oauth] prebuilt Mira ID OAuth service
 * @param {object} [options.browserSession] same-origin browser session resolver seam
 * @param {object} [options.web] prebuilt login page service (tests/composition)
 * @param {string} [options.oauthAuthOrigin] trusted Mira ID HTTPS origin
 * @param {Function} [options.oauthFetch] Mira ID HTTP seam (tests/diagnostics)
 * @param {object} [options.mcpConfig] `loadMcpConfig()` result
 * @param {Function} [options.mcpAuthenticate] bearer verifier seam
 * @param {Function} [options.mcpFetch] Cloud Auth/JWKS fetch seam
 * @param {Function} [options.mcpVerifySession] Cloud session verifier seam
 * @param {Function} [options.mcpVerifyServiceCredential] service credential verifier seam
 * @param {Function} [options.mcpAuthorizeAccount] account authorization seam
 * @param {number} [options.mcpPageSize] tools/list page size (tests/diagnostics)
 * @param {number} [options.mcpToolTimeoutMs] ask completion wait bound
 */
export function createManagementApi(options = {}) {
  const host = normalizeApiHost(options.host ?? DEFAULT_API_HOST);
  const port = normalizeApiPort(options.port ?? DEFAULT_API_PORT);
  const shutdownTimeoutMs = Number.isFinite(options.shutdownTimeoutMs)
    ? Math.max(50, options.shutdownTimeoutMs)
    : API_LIMITS.defaultShutdownTimeoutMs;
  const logger = options.logger ?? {};
  const publicOrigin = options.publicOrigin ?? MCP_DEFAULTS.publicOrigin;

  const delivering = options.deliveringScheduler ?? null;
  if (delivering && options.scheduler && options.scheduler !== delivering.scheduler) {
    throw new TypeError("scheduler must match deliveringScheduler.scheduler");
  }
  const ask =
    options.askService ??
    (options.askStore
      ? createAskService({
          store: options.askStore,
          runtime: options.askRuntime ?? null,
          accountId: options.askAccountId,
          now: options.now,
          detachGraceMs: options.askDetachGraceMs,
          heartbeatMs: options.askHeartbeatMs,
          idempotencyWindowMs: options.askIdempotencyWindowMs,
          quota: options.askQuota,
          logger,
        })
      : null);
  // The production composition root passes no `askAccountId`, so every Ask
  // request must carry the gateway's verified account header. The explicit
  // account is retained only as a direct-call/test seam.
  const requireAskAccountHeader =
    typeof options.askRequireAccountHeader === "boolean"
      ? options.askRequireAccountHeader
      : options.askAccountId === undefined;
  const baseMcpConfig = options.mcpConfig ?? loadMcpConfig(options.env ?? process.env);
  const identityAppId = options.applicationIdentity?.appId;
  const mcpConfig =
    !baseMcpConfig.appId && typeof identityAppId === "string" && identityAppId.length > 0
      ? { ...baseMcpConfig, appId: identityAppId }
      : baseMcpConfig;
  const mcp =
    options.mcp ??
    createMcpService({
      ask,
      config: mcpConfig,
      authenticate: options.mcpAuthenticate,
      fetchImpl: options.mcpFetch,
      verifySession: options.mcpVerifySession,
      verifyServiceCredential: options.mcpVerifyServiceCredential,
      authorizeAccount: options.mcpAuthorizeAccount,
      now: options.now,
      pageSize: options.mcpPageSize,
      toolTimeoutMs: options.mcpToolTimeoutMs,
      logger,
    });
  let application = options.application ?? null;
  let applicationPromise = null;
  const applicationClock = options.applicationNow ?? (() => {
    const value = typeof options.now === "function" ? options.now() : Date.now();
    const timestamp = value instanceof Date ? value.getTime() : Number(value);
    return Number.isFinite(timestamp) ? timestamp : Date.now();
  });
  function getApplication() {
    if (application) return Promise.resolve(application);
    if (!applicationPromise) {
      applicationPromise = (async () => {
        const identity = options.applicationIdentity ??
          await loadOrCreateApplicationIdentity({
            stateDir: options.stateDir,
            env: options.env ?? process.env,
            logger,
          });
        application = createMiraApplicationService({
          identity,
          publicOrigin: options.publicOrigin,
          now: applicationClock,
          logger,
        });
        return application;
      })().catch((error) => {
        applicationPromise = null;
        throw error;
      });
    }
    return applicationPromise;
  }
  let oauth = options.oauth ?? null;
  let oauthPromise = null;
  function getOAuth() {
    if (oauth) return Promise.resolve(oauth);
    if (!oauthPromise) {
      oauthPromise = (async () => {
        let appId = options.applicationIdentity?.appId;
        if (!appId) appId = (await getApplication()).identity?.appId;
        if (typeof appId !== "string" || appId.length === 0) {
          throw new Error("application identity is unavailable");
        }
        oauth = createMiraOAuthService({
          appId,
          publicOrigin: options.publicOrigin,
          authOrigin: options.oauthAuthOrigin,
          stateDir: options.stateDir,
          env: options.env ?? process.env,
          now: options.now,
          fetchImpl: options.oauthFetch,
          logger,
        });
        return oauth;
      })().catch((error) => {
        oauthPromise = null;
        throw error;
      });
    }
    return oauthPromise;
  }
  // The same-origin browser session is the Web client identity. It is only
  // enabled when this process actually owns OAuth state, so direct-call and
  // test compositions without a state directory keep the ticket-only contract.
  const browserSessionEnabled = Boolean(
    options.browserSession || options.oauth || options.applicationIdentity || options.stateDir,
  );
  const browserSession = options.browserSession ?? (browserSessionEnabled
    ? {
        async authenticate(headers) {
          // Do not initialize OAuth state for an anonymous request that cannot
          // possibly carry a browser session.
          if (!readCookie(headers?.cookie, OAUTH_SESSION_COOKIE)) return { ok: false };
          let service;
          try {
            service = await getOAuth();
          } catch {
            return { ok: false };
          }
          if (typeof service.resolveBrowserSession !== "function") return { ok: false };
          return await service.resolveBrowserSession(headers);
        },
      }
    : null);
  const web = options.web ?? createWebUiService();
  const controller = createApiController({
    scheduler: delivering?.scheduler ?? options.scheduler,
    getRunDelivery: typeof delivering?.getRunDelivery === "function"
      ? (runId) => delivering.getRunDelivery(runId)
      : null,
    runsDir: options.runsDir,
    env: options.env,
    now: options.now,
    logger,
    ask,
    requireAskAccountHeader,
    conversation: options.conversation ?? null,
    instanceAuth: options.instanceAuth ?? null,
    imBindings: options.imBindings ?? null,
    accountSchedules: options.accountSchedules ?? null,
    ownerAccountId: options.ownerAccountId ?? null,
    browserSession,
    publicOrigin,
  });
  const router = createApiRouter({ controller });

  let server = null;
  let listenAddress = null;
  let startPromise = null;
  let stopPromise = null;
  let closing = false;
  const inFlight = new Set();

  async function handle(req, res) {
    const startedAt = Date.now();
    const requestId = randomBytes(6).toString("hex");
    const entry = { requestId, route: "unmatched" };
    inFlight.add(entry);
    let status = 500;
    let route = "unmatched";
    let streaming = false;
    let logged = false;

    const logRequest = () => {
      if (logged) return;
      logged = true;
      logger.info?.(`api: ${req.method ?? "?"} ${route} -> ${status} (${Date.now() - startedAt}ms) request ${requestId}`);
    };

    const write = (result) => {
      status = result.status;
      route = result.route ?? route;
      if (res.writableEnded || res.destroyed) return;
      if (result.empty) {
        res.writeHead(result.status, {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-request-id": requestId,
          ...result.headers,
        });
        res.end();
        return;
      }
      const binary = Buffer.isBuffer(result.binary);
      const raw = !binary && typeof result.rawBody === "string";
      const payload = binary ? result.binary : raw ? result.rawBody : JSON.stringify(result.body);
      res.writeHead(result.status, {
        ...(binary ? {} : { "content-type": "application/json; charset=utf-8" }),
        "content-length": Buffer.byteLength(payload),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-request-id": requestId,
        ...result.headers,
      });
      res.end(payload);
    };

    const writeEventStream = (result) => {
      const stream = result.stream;
      status = result.status;
      route = result.route ?? route;
      if (res.writableEnded || res.destroyed) {
        // The client may have disconnected while replay was being read; release
        // the subscriber so the detach grace timer can run.
        try {
          stream.close?.();
        } catch {
          // Already gone.
        }
        streaming = false;
        inFlight.delete(entry);
        logRequest();
        return;
      }

      // SSE: no content-length, no compression, headers flushed before the
      // first frame so `curl -N` sees progress instead of one final burst.
      res.writeHead(result.status, {
        ...stream.headers,
        "x-request-id": requestId,
      });
      res.flushHeaders();

      const finish = () => {
        if (!streaming) return;
        streaming = false;
        try {
          stream.close?.();
        } catch {
          // Closing an already-finished stream is harmless.
        }
        inFlight.delete(entry);
        logRequest();
      };

      const sink = {
        write(chunk) {
          if (!res.writableEnded && !res.destroyed) res.write(chunk);
        },
        end() {
          if (!res.writableEnded && !res.destroyed) res.end();
        },
      };

      res.once("close", finish);
      try {
        stream.start(sink);
      } catch (error) {
        logger.warn?.(`api: ask stream failed (${error?.name ?? "Error"})`);
        finish();
        if (!res.writableEnded && !res.destroyed) res.end();
      }
    };

    try {
      if (closing) {
        write({
          status: 503,
          route: "shutdown",
          body: { ok: false, error: apiErrorRecord(API_ERROR.BUSY, "server is shutting down") },
          headers: { connection: "close" },
        });
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const query = Object.fromEntries(url.searchParams.entries());
      if (WEB_PATHS.has(url.pathname)) {
        const result = web.handleHttp({ method: req.method, pathname: url.pathname, headers: req.headers });
        write({ ...result, route: "web.login" });
        return;
      }
      if (OAUTH_PATHS.has(url.pathname)) {
        let service;
        try {
          service = await getOAuth();
        } catch {
          write({
            status: 503,
            route: "oauth.unavailable",
            body: { ok: false, error: { code: "oauth_unavailable" } },
          });
          return;
        }
        const result = await service.handleHttp({
          method: req.method,
          pathname: url.pathname,
          query,
          headers: req.headers,
        });
        write({ ...result, route: `oauth.${url.pathname.slice("/oauth/".length)}` });
        return;
      }
      const manifestPath = url.pathname === MIRA_APPLICATION_MANIFEST_PATH;
      const verifyPath = url.pathname === MIRA_REGISTRATION_VERIFY_PATH;
      if (manifestPath || verifyPath) {
        let body;
        try {
          body = req.method === "POST" ? await readJsonBody(req, APPLICATION_LIMITS.maxBodyBytes) : undefined;
        } catch (error) {
          const apiError = error instanceof ApiError
            ? error
            : new ApiError(API_ERROR.INVALID_REQUEST, "invalid request body");
          write({
            status: apiError.status,
            route: manifestPath ? "mira.application" : "mira.verify_registration",
            body: { ok: false, error: apiErrorRecord(apiError.code, apiError.message) },
            headers: apiError.headers,
          });
          return;
        }
        let service;
        try {
          service = await getApplication();
        } catch {
          write({
            status: 503,
            route: manifestPath ? "mira.application" : "mira.verify_registration",
            body: { ok: false, error: { code: "application_identity_unavailable" } },
          });
          return;
        }
        const forwardedIp = req.headers[APPLICATION_CLIENT_IP_HEADER];
        const clientIp = typeof forwardedIp === "string" && forwardedIp.trim().length > 0
          ? forwardedIp.trim()
          : req.socket?.remoteAddress ?? "unknown";
        const result = await service.handleHttp({
          method: req.method,
          pathname: url.pathname,
          headers: req.headers,
          body,
          clientIp,
        });
        write({
          ...result,
          route: manifestPath ? "mira.application" : "mira.verify_registration",
        });
        return;
      }
      const mcpPath = url.pathname === "/mcp" || url.pathname === "/mcp/";
      const metadataPath =
        url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp";
      if (mcpPath || metadataPath) {
        const maxBodyBytes = ASK_LIMITS.maxPromptBytes + 8 * 1024;
        let body;
        try {
          body = req.method === "POST" ? await readJsonBody(req, maxBodyBytes) : undefined;
        } catch (error) {
          if (error instanceof ApiError && error.code === API_ERROR.INVALID_REQUEST) {
            write({
              status: 400,
              route: mcpPath ? "mcp" : "mcp.resource_metadata",
              body: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
            });
            return;
          }
          throw error;
        }
        const result = await mcp.handleHttp({
          method: req.method,
          pathname: url.pathname,
          headers: req.headers,
          body,
        });
        write({ ...result, route: mcpPath ? "mcp" : "mcp.resource_metadata" });
        return;
      }
      // A conversation attachment is raw multipart bytes, not JSON. It has its
      // own bounded reader so the JSON body cap does not apply.
      const attachmentUploadPath =
        req.method === "POST" && /^\/v1\/conversations\/[^/]+\/attachments\/?$/.test(url.pathname);
      if (attachmentUploadPath) {
        const rawBody = await readRawBody(req, ATTACHMENT_LIMITS.maxUploadBytes);
        const result = await router.dispatch({
          method: req.method,
          pathname: url.pathname,
          query,
          headers: req.headers,
          rawBody,
          contentType: req.headers["content-type"],
        });
        write(result);
        return;
      }
      // An Ask prompt may be up to 128KB; the JSON envelope needs a little
      // headroom. Every other control route keeps the small management limit.
      const askCreatePath = url.pathname === "/v1/ask" || url.pathname === "/v1/ask/";
      const conversationMessagePath =
        req.method === "POST" && /^\/v1\/conversations\/[^/]+\/messages\/?$/.test(url.pathname);
      const maxBodyBytes = askCreatePath || conversationMessagePath
        ? ASK_LIMITS.maxPromptBytes + 8 * 1024
        : API_LIMITS.maxBodyBytes;
      const body = req.method === "POST" || req.method === "PATCH" ? await readJsonBody(req, maxBodyBytes) : undefined;
      const result = await router.dispatch({
        method: req.method,
        pathname: url.pathname,
        query,
        body,
        headers: req.headers,
      });
      if (result.stream) {
        streaming = true;
        writeEventStream(result);
        return;
      }
      write(result);
    } catch (error) {
      const apiError =
        error instanceof ApiError
          ? error
          : new ApiError(API_ERROR.INTERNAL_ERROR, "internal error", { cause: error });
      if (apiError.code === API_ERROR.INTERNAL_ERROR) {
        logger.warn?.(`api: internal error (${error?.name ?? "Error"})`);
      }
      write({
        status: apiError.status,
        body: { ok: false, error: apiErrorRecord(apiError.code, apiError.message) },
        headers: apiError.headers,
      });
    } finally {
      if (!streaming) {
        inFlight.delete(entry);
        logRequest();
      }
    }
  }

  async function start() {
    if (stopPromise) {
      throw new ApiError(API_ERROR.CONFLICT, "this management API instance was stopped; create a new instance");
    }
    if (startPromise) return startPromise;
    startPromise = (async () => {
      const httpServer = createServer((req, res) => {
        void handle(req, res);
      });
      httpServer.on("clientError", (_error, socket) => {
        if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
      });
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            httpServer.off("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            httpServer.off("error", onError);
            resolve();
          };
          httpServer.once("error", onError);
          httpServer.once("listening", onListening);
          httpServer.listen({ host, port });
        });
      } catch (error) {
        throw new ApiError(
          API_ERROR.INVALID_REQUEST,
          `cannot listen on ${host}:${port} (${error?.code ?? "listen error"})`,
          { cause: error },
        );
      }
      server = httpServer;
      listenAddress = formatListenAddress(httpServer.address());
      logger.info?.(`api: listening on ${listenAddress.url} (loopback only)`);
      return listenAddress;
    })();
    return startPromise;
  }

  async function stop() {
    if (stopPromise) return stopPromise;
    closing = true;
    stopPromise = (async () => {
      // A stop that races the initial bind must still own the resulting
      // listener, otherwise the process would keep an unreachable server.
      if (startPromise && !server) await startPromise.catch(() => {});
      const httpServer = server;
      if (!httpServer) {
        return { stopped: true, forced: false };
      }
      const closed = new Promise((resolve) => httpServer.close(() => resolve()));
      httpServer.closeIdleConnections?.();

      const deadline = Date.now() + shutdownTimeoutMs;
      while (inFlight.size > 0 && Date.now() < deadline) await sleep(10);
      const forced = inFlight.size > 0;
      if (forced) httpServer.closeAllConnections?.();
      else httpServer.closeIdleConnections?.();
      await Promise.race([closed, sleep(Math.max(100, shutdownTimeoutMs))]);

      server = null;
      listenAddress = null;
      logger.info?.(`api: stopped (${forced ? "forced" : "drained"})`);
      return { stopped: true, forced };
    })();
    return stopPromise;
  }

  return {
    start,
    stop,
    get address() {
      return listenAddress;
    },
    get listening() {
      return Boolean(server?.listening);
    },
    router,
    controller,
    mcp,
  };
}
