/**
 * Deterministic fixtures for AGT-103 Ask/SSE tests.
 *
 * The fake store implements only the B2 boundary (persistence + seq), not the
 * production event log. The runtime is a controllable B1 substitute. Neither
 * talks to a network or the real Pi SDK.
 */
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject, settled: false };
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function utcStamp(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z").replace("T", "T").slice(0, 15);
}

function makeRunId(now) {
  // `r-YYYYMMDDThhmmss-<6 lowercase hex>` matches the frozen Ask contract.
  return `r-${utcStamp(now())}-${randomBytes(3).toString("hex")}`;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * In-memory B2-compatible store.
 *
 * `readEvents(since)` is intentionally inclusive (`seq >= since`) because that
 * is how the AGT-102 card describes it; the Ask stream must filter duplicates
 * itself.
 */
export function createFakeAskStore({ now = () => new Date() } = {}) {
  const runs = new Map();

  function owned(accountId, runId) {
    const run = runs.get(runId);
    if (!run || run.accountId !== accountId) return null;
    return run;
  }

  function view(run) {
    if (!run) return null;
    return clone({
      ...run,
      events: run.events,
    });
  }

  return {
    runs,
    async createAskRun({ accountId, prompt, maxOutputTokens, clientRequestId, createdAt }) {
      if (typeof accountId !== "string" || accountId.length === 0) {
        throw Object.assign(new Error("accountId required"), { code: "invalid_request" });
      }
      const runId = makeRunId(now);
      const run = {
        runId,
        accountId,
        prompt,
        maxOutputTokens,
        clientRequestId: clientRequestId ?? null,
        status: "queued",
        answer: "",
        finishReason: null,
        usage: null,
        lastEventSeq: 0,
        detachedAt: null,
        cancelledBy: null,
        createdAt: createdAt ?? now().toISOString(),
        startedAt: null,
        endedAt: null,
        events: [],
      };
      runs.set(runId, run);
      return view(run);
    },

    async appendEvent(accountId, runId, input) {
      const run = owned(accountId, runId);
      if (!run) throw Object.assign(new Error("ask run not found"), { code: "not_found" });
      const event = {
        seq: run.events.length + 1,
        type: input.type,
        data: clone(input.data ?? {}),
      };
      run.events.push(event);
      run.lastEventSeq = event.seq;
      if (run.status === "queued") {
        run.status = "running";
        run.startedAt = now().toISOString();
      }
      return clone(event);
    },

    async finalizeAskRun(accountId, runId, patch) {
      const run = owned(accountId, runId);
      if (!run) throw Object.assign(new Error("ask run not found"), { code: "not_found" });
      Object.assign(run, clone(patch));
      run.endedAt = patch.endedAt ?? now().toISOString();
      return view(run);
    },

    async readAskRun(accountId, runId) {
      return view(owned(accountId, runId));
    },

    async readEvents(accountId, runId, since) {
      const run = owned(accountId, runId);
      if (!run) throw Object.assign(new Error("ask run not found"), { code: "not_found" });
      const from = Number.isSafeInteger(since) && since >= 0 ? since : 0;
      return run.events.filter((event) => event.seq >= from).map(clone);
    },

    async clearDetached(accountId, runId) {
      const run = owned(accountId, runId);
      if (run) run.detachedAt = null;
    },

    async markDetached(accountId, runId, { at }) {
      const run = owned(accountId, runId);
      if (run) run.detachedAt = at;
    },

    /** Seed a run owned by someone else (authorization negative cases). */
    seedRun({ accountId, runId, status = "running", answer = "", events = [] }) {
      const run = {
        runId,
        accountId,
        prompt: "seeded",
        maxOutputTokens: 4096,
        clientRequestId: null,
        status,
        answer,
        finishReason: null,
        usage: null,
        lastEventSeq: events.length,
        detachedAt: null,
        cancelledBy: null,
        createdAt: now().toISOString(),
        startedAt: now().toISOString(),
        endedAt: null,
        events: events.map((event, index) => ({ seq: index + 1, ...clone(event) })),
      };
      runs.set(runId, run);
      return view(run);
    },
  };
}

/** A B1 runtime whose deltas and final record are driven by the test. */
export function createControllableRuntime() {
  const handles = [];
  const waiters = [];
  let nextIndex = 0;

  const runtime = {
    model: { providerId: "fake", modelId: "fake-model", api: "fake" },
    run(prompt, { signal, onEvent } = {}) {
      const completion = deferred();
      const handle = {
        prompt,
        signal,
        onEvent,
        deltas: [],
        emittedAt: [],
        emit(text) {
          this.deltas.push(text);
          this.emittedAt.push(Date.now());
          onEvent?.({ type: "text_delta", delta: text });
        },
        finish(record = {}) {
          completion.settled = true;
          const text = record.text ?? this.deltas.join("");
          completion.resolve({
            status: record.status ?? "succeeded",
            text,
            stopReason: record.stopReason ?? "stop",
            durationMs: record.durationMs ?? 0,
            usage: record.usage ?? { input: 3, output: text.length, total: 3 + text.length },
            ...record,
          });
        },
        fail() {
          completion.settled = true;
          completion.resolve({ status: "failed", text: "", stopReason: "error", usage: { input: 0, output: 0, total: 0 } });
        },
      };
      handles.push(handle);
      for (const waiter of waiters.splice(0)) waiter(handle);
      signal?.addEventListener(
        "abort",
        () => {
          if (completion.settled) return;
          completion.settled = true;
          completion.resolve({
            status: "cancelled",
            text: handle.deltas.join(""),
            stopReason: "aborted",
            usage: { input: 0, output: 0, total: 0 },
          });
        },
        { once: true },
      );
      return completion.promise;
    },
  };

  return {
    runtime,
    handles,
    async nextRun() {
      if (nextIndex < handles.length) return handles[nextIndex++];
      return await new Promise((resolve) => waiters.push(resolve));
    },
  };
}

/** A runtime that completes immediately; useful for validation/idempotency. */
export function createAutoRuntime({ text = "ok" } = {}) {
  return {
    model: { providerId: "fake", modelId: "fake-model", api: "fake" },
    async run(_prompt, { signal, onEvent } = {}) {
      if (signal?.aborted) {
        return { status: "cancelled", text: "", stopReason: "aborted", usage: { input: 0, output: 0, total: 0 } };
      }
      onEvent?.({ type: "text_delta", delta: text });
      return {
        status: "succeeded",
        text,
        stopReason: "stop",
        durationMs: 0,
        usage: { input: 1, output: text.length, total: 1 + text.length },
      };
    },
  };
}

function parseSseBlock(raw, at) {
  if (raw.startsWith(":")) {
    return { comment: raw.slice(1).trim(), id: null, event: null, data: null, at };
  }
  const fields = {};
  const dataLines = [];
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const index = line.indexOf(":");
    const name = index === -1 ? line : line.slice(0, index);
    const value = index === -1 ? "" : line.slice(index + 1).replace(/^ /, "");
    if (name === "data") dataLines.push(value);
    else fields[name] = value;
  }
  let data = null;
  if (dataLines.length > 0) {
    const text = dataLines.join("\n");
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return {
    id: fields.id !== undefined ? Number(fields.id) : null,
    event: fields.event ?? null,
    data,
    at,
  };
}

/**
 * Open an SSE connection and expose frame/event waiters.
 *
 * @returns {Promise<{frames: object[], waitFor: Function, waitForEvent: Function, waitForEnd: Function, close: Function, headers: object, ended: boolean}>}
 */
export function openSse({ url, method = "GET", headers = {}, body, timeoutMs = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    const init = { method, headers: { accept: "text/event-stream", ...headers } };
    let payload;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      init.headers["content-type"] = "application/json";
      init.headers["content-length"] = Buffer.byteLength(payload);
    }
    const startedAt = Date.now();
    const req = httpRequest(url, init, (res) => {
      const frames = [];
      const waiters = [];
      const endWaiters = [];
      let buffer = "";
      let ended = false;

      const settle = () => {
        for (const waiter of [...waiters]) {
          const index = frames.findIndex((frame) => waiter.predicate(frame));
          if (index !== -1) {
            waiters.splice(waiters.indexOf(waiter), 1);
            clearTimeout(waiter.timer);
            waiter.resolve(frames[index]);
          }
        }
        if (ended) {
          for (const waiter of endWaiters.splice(0)) {
            clearTimeout(waiter.timer);
            waiter.resolve(true);
          }
        }
      };

      res.on("data", (chunk) => {
        const at = Date.now();
        buffer += chunk.toString("utf8");
        let index;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          frames.push(parseSseBlock(raw, at));
        }
        settle();
      });
      res.on("end", () => {
        ended = true;
        settle();
      });
      res.on("error", () => {
        ended = true;
        settle();
      });

      const waiter = (predicate, ms) =>
        new Promise((resolveFrame, rejectFrame) => {
          const existing = frames.find((frame) => predicate(frame));
          if (existing) {
            resolveFrame(existing);
            return;
          }
          if (ended) {
            rejectFrame(new Error("SSE connection ended before the expected frame"));
            return;
          }
          const entry = {
            predicate,
            resolve: resolveFrame,
            reject: rejectFrame,
            timer: setTimeout(() => {
              const current = waiters.indexOf(entry);
              if (current !== -1) waiters.splice(current, 1);
              rejectFrame(new Error(`timed out waiting for an SSE frame after ${ms}ms`));
            }, ms),
          };
          waiters.push(entry);
        });

      const client = {
        req,
        res,
        frames,
        headers: res.headers,
        startedAt,
        get ended() {
          return ended;
        },
        firstFrameAt: () => frames[0]?.at ?? null,
        waitFor(predicate, ms = timeoutMs) {
          return waiter(predicate, ms);
        },
        waitForEvent(name, extra = () => true, ms = timeoutMs) {
          return waiter((frame) => frame.event === name && extra(frame), ms);
        },
        waitForSeq(seq, ms = timeoutMs) {
          return waiter((frame) => frame.id === seq, ms);
        },
        waitForEnd(ms = timeoutMs) {
          return new Promise((resolveEnd, rejectEnd) => {
            if (ended) {
              resolveEnd(true);
              return;
            }
            const entry = {
              resolve: resolveEnd,
              timer: setTimeout(() => {
                const current = endWaiters.indexOf(entry);
                if (current !== -1) endWaiters.splice(current, 1);
                rejectEnd(new Error(`timed out waiting for SSE close after ${ms}ms`));
              }, ms),
            };
            endWaiters.push(entry);
          });
        },
        close() {
          req.destroy();
        },
      };
      resolve(client);
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("SSE request timeout")));
    req.end(payload);
  });
}
