/**
 * Server-sent event engine for the Ask API (AGT-103).
 *
 * This module owns only wire framing and replay/live ordering. It deliberately
 * does not store events: `readEvents` and `subscribe` are injected. That keeps
 * AGT-103 verifiable without the AGT-102 (B2) event log while letting the same
 * code run against the real store once it lands.
 *
 * Contract highlights (docs/architecture/ask-sse-v1.md):
 *
 * - one `id` per event equal to `data.seq`, strictly increasing, no holes;
 * - a terminal `done`/`error` frame is written at most once and closes the
 *   stream immediately;
 * - comments (`: ping`) are heartbeats, not events, and never consume a `seq`;
 * - replay of `seq <= since` is filtered even if the store's `readEvents` is
 *   inclusive, which is how B2 currently defines it.
 */

export const ASK_SSE_HEADERS = Object.freeze({
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store",
  "x-accel-buffering": "no",
  connection: "keep-alive",
  "x-content-type-options": "nosniff",
});

const HEARTBEAT_FRAME = ": ping\n\n";
const TERMINAL_TYPES = new Set(["done", "error"]);

function eventType(event) {
  const type = event?.type ?? event?.event;
  return typeof type === "string" && type.length > 0 ? type : null;
}

function eventSeq(event) {
  const seq = event?.seq ?? event?.data?.seq;
  return Number.isSafeInteger(seq) && seq >= 1 ? seq : null;
}

export function isTerminalAskEvent(event) {
  return TERMINAL_TYPES.has(eventType(event));
}

/** Render one SSE frame; returns `""` for a malformed event. */
export function formatAskEvent(event) {
  const seq = eventSeq(event);
  const type = eventType(event);
  if (seq === null || type === null) return "";
  const { seq: _seq, type: _type, event: _event, data, ...rest } = event;
  const payload = {
    ...rest,
    ...(data && typeof data === "object" && !Array.isArray(data) ? data : {}),
    seq,
  };
  return `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/**
 * Create one live SSE stream over an injected event source.
 *
 * @param {object} options
 * @param {(since: number) => Promise<object[]>} options.readEvents
 *   Stored events with `seq >= since`; the engine filters `seq <= since`.
 * @param {(listener: (event: object) => void) => (() => void)} options.subscribe
 *   Registers a live listener; returns an unsubscribe function.
 * @param {number} [options.since] last sequence already held by the client
 * @param {number} [options.heartbeatMs] `: ping` interval; `0` disables it
 * @param {(event: object) => void} [options.onTerminal] terminal event observed
 * @param {(info: {terminal: boolean}) => void} [options.onClose] stream ended
 * @param {boolean} [options.endAfterReplay] close after replay when the run is
 *   already terminal but `since` asked beyond the terminal event
 * @param {object} [options.logger] `{ warn? }`; never receives prompt/delta text
 * @returns {Promise<{headers: object, start: Function, close: Function, terminal: boolean}>}
 */
export async function createAskStream({
  readEvents,
  subscribe,
  since = 0,
  heartbeatMs = 15_000,
  onTerminal,
  onClose,
  endAfterReplay = false,
  logger = {},
} = {}) {
  if (typeof readEvents !== "function") {
    throw new TypeError("createAskStream requires readEvents");
  }

  const startSeq = Number.isSafeInteger(since) && since >= 0 ? since : 0;
  let sink = null;
  let started = false;
  let closed = false;
  let terminal = false;
  let lastSeq = startSeq;
  let heartbeat = null;
  let unsubscribe = () => {};

  const stopHeartbeat = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  const notifyClose = () => {
    try {
      onClose?.({ terminal });
    } catch {
      // Observation callbacks must never break the stream.
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    stopHeartbeat();
    unsubscribe();
    notifyClose();
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    terminal = true;
    stopHeartbeat();
    unsubscribe();
    notifyClose();
    sink?.end();
  };

  const write = (frame) => {
    if (!closed && frame) sink?.write(frame);
  };

  const emit = (event) => {
    if (closed) return;
    const seq = eventSeq(event);
    if (seq === null || seq <= lastSeq) return;
    if (seq !== lastSeq + 1) {
      logger.warn?.(`ask: non-contiguous event seq (expected ${lastSeq + 1}, got ${seq})`);
    }
    lastSeq = seq;
    write(formatAskEvent(event));
    if (isTerminalAskEvent(event)) {
      try {
        onTerminal?.(event);
      } catch {
        // Observation only.
      }
      finish();
    }
  };

  // Subscribe before reading so an event appended between replay and the live
  // hand-off is buffered instead of lost.
  const pendingLive = [];
  if (typeof subscribe === "function") {
    const unsubscribeCandidate = subscribe((event) => {
      if (closed) return;
      if (started) emit(event);
      else pendingLive.push(event);
    });
    if (typeof unsubscribeCandidate === "function") unsubscribe = unsubscribeCandidate;
  }

  let replay;
  try {
    replay = (await readEvents(startSeq)) ?? [];
  } catch (error) {
    unsubscribe();
    throw error;
  }

  const orderedReplay = Array.isArray(replay)
    ? [...replay].filter((event) => eventSeq(event) !== null).sort((a, b) => eventSeq(a) - eventSeq(b))
    : [];

  const start = (nextSink) => {
    sink = nextSink;
    if (closed) {
      sink.end();
      return close;
    }
    for (const event of orderedReplay) {
      emit(event);
      if (closed) return close;
    }
    started = true;
    const orderedLive = pendingLive
      .filter((event) => eventSeq(event) !== null)
      .sort((a, b) => eventSeq(a) - eventSeq(b));
    for (const event of orderedLive) {
      emit(event);
      if (closed) return close;
    }
    pendingLive.length = 0;
    if (endAfterReplay && !closed) {
      // The run is already terminal, but `since` was at/after the terminal
      // event so replay produced nothing. Close instead of hanging a heartbeat.
      finish();
      return close;
    }
    if (heartbeatMs > 0) {
      heartbeat = setInterval(() => write(HEARTBEAT_FRAME), heartbeatMs);
      heartbeat.unref?.();
    }
    return close;
  };

  return {
    headers: ASK_SSE_HEADERS,
    start,
    close,
    get terminal() {
      return terminal;
    },
  };
}
