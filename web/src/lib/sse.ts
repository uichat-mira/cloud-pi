import type {
  AskErrorEvent,
  AskEvent,
  AskEventMeta,
  AskUsage,
  ToolStepView,
  TurnPhase,
  TurnSnapshot,
} from "../api/types";

export interface SseFrame {
  id: string | null;
  event: string | null;
  data: string;
}

export interface SseParser {
  push(chunk: string): SseFrame[];
  flush(): SseFrame[];
}

const KNOWN_EVENTS = new Set(["meta", "delta", "tool", "done", "error"]);

function parseBlock(block: string): SseFrame | null {
  let id: string | null = null;
  let event: string | null = null;
  const dataLines: string[] = [];

  for (const line of block.split("\n")) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "id") id = value;
    else if (field === "event") event = value;
    else if (field === "data") dataLines.push(value);
    // `retry` and unknown fields are intentionally ignored.
  }

  if (dataLines.length === 0 && event === null && id === null) return null;
  return { id, event, data: dataLines.join("\n") };
}

function normalizeNewlines(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n");
  // A trailing CR may be the first half of a CRLF split across chunks.
  return normalized.endsWith("\r") ? normalized : normalized.replace(/\r/g, "\n");
}

/**
 * Incremental SSE framer. It accepts arbitrarily split network chunks, ignores
 * `: ping` heartbeats and unknown fields, and never invokes the event decoder.
 */
export function createSseParser(): SseParser {
  let buffer = "";

  function drain(): SseFrame[] {
    const frames: SseFrame[] = [];
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const frame = parseBlock(block);
      if (frame) frames.push(frame);
      boundary = buffer.indexOf("\n\n");
    }
    return frames;
  }

  return {
    push(chunk: string): SseFrame[] {
      buffer = normalizeNewlines(buffer + chunk);
      return drain();
    },
    flush(): SseFrame[] {
      buffer = buffer.replace(/\r/g, "\n");
      const frames = drain();
      if (buffer.trim() !== "") {
        const frame = parseBlock(buffer);
        if (frame) frames.push(frame);
      }
      buffer = "";
      return frames;
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function safeSeq(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function projectUsage(value: unknown): AskUsage | null {
  const record = asRecord(value);
  if (!record) return null;
  return {
    inputTokens: typeof record.inputTokens === "number" ? record.inputTokens : 0,
    outputTokens: typeof record.outputTokens === "number" ? record.outputTokens : 0,
    usageSource: record.usageSource === "estimated" ? "estimated" : "provider",
  };
}

/**
 * Decode one frame into the `cloud.pi.ask.v2` event set (v1 plus the additive
 * `tool` event). Unknown event types and malformed payloads return `null`; the
 * caller ignores them instead of crashing.
 */
export function decodeAskEvent(frame: SseFrame): AskEvent | null {
  if (frame.event === null || !KNOWN_EVENTS.has(frame.event)) return null;
  let payload: Record<string, unknown>;
  try {
    const parsed = asRecord(JSON.parse(frame.data));
    if (!parsed) return null;
    payload = parsed;
  } catch {
    return null;
  }

  const seq = safeSeq(payload.seq) ?? safeSeq(Number(frame.id));
  if (seq === null) return null;

  if (frame.event === "meta") {
    const meta = { ...payload } as AskEventMeta;
    delete (meta as Record<string, unknown>).seq;
    return { type: "meta", seq, meta };
  }

  if (frame.event === "delta") {
    if (typeof payload.text !== "string") return null;
    return { type: "delta", seq, text: payload.text };
  }

  if (frame.event === "tool") {
    if (payload.phase !== "started" && payload.phase !== "finished") return null;
    if (typeof payload.name !== "string" || payload.name.length === 0) return null;
    return {
      type: "tool",
      seq,
      phase: payload.phase,
      name: payload.name,
      summary: typeof payload.summary === "string" ? payload.summary : null,
      durationMs:
        typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs)
          ? payload.durationMs
          : undefined,
      ok: typeof payload.ok === "boolean" ? payload.ok : undefined,
      cancelled: payload.cancelled === true,
    };
  }

  if (frame.event === "done") {
    return {
      type: "done",
      seq,
      finishReason: typeof payload.finishReason === "string" ? payload.finishReason : null,
      usage: projectUsage(payload.usage),
      durationMs: typeof payload.durationMs === "number" ? payload.durationMs : undefined,
    };
  }

  if (typeof payload.code !== "string") return null;
  return {
    type: "error",
    seq,
    code: payload.code,
    message: typeof payload.message === "string" ? payload.message : "",
    retryable: payload.retryable === true,
    retryAfterMs: typeof payload.retryAfterMs === "number" ? payload.retryAfterMs : undefined,
  };
}

/** Strict `seq` gate for replay/live handoff duplicates. */
export function createEventSequencer(startSeq = 0) {
  let lastSeq = Number.isSafeInteger(startSeq) && startSeq >= 0 ? startSeq : 0;
  return {
    get lastSeq(): number {
      return lastSeq;
    },
    accept(seq: number): boolean {
      if (!Number.isSafeInteger(seq) || seq <= lastSeq) return false;
      lastSeq = seq;
      return true;
    },
  };
}

export interface TurnAssembler {
  readonly lastSeq: number;
  apply(event: AskEvent): boolean;
  snapshot(): TurnSnapshot;
}

/**
 * Accumulates accepted delta fragments. Duplicate or non-monotonic seq values
 * are dropped before they can be concatenated, which is the client-side half of
 * the reconnect contract.
 */
export function createTurnAssembler(startSeq = 0): TurnAssembler {
  const sequencer = createEventSequencer(startSeq);
  let text = "";
  let phase: TurnPhase = "streaming";
  let meta: AskEventMeta | null = null;
  let error: AskErrorEvent | null = null;
  let finishReason: string | null = null;
  const tools: ToolStepView[] = [];

  function applyTool(event: Extract<AskEvent, { type: "tool" }>): void {
    if (event.phase === "started") {
      tools.push({
        key: `t-${event.seq}`,
        seq: event.seq,
        phase: "started",
        name: event.name,
        summary: event.summary,
        durationMs: null,
        ok: null,
        cancelled: false,
      });
      return;
    }
    let step: ToolStepView | null = null;
    for (let index = tools.length - 1; index >= 0; index -= 1) {
      if (tools[index].phase === "started" && tools[index].name === event.name) {
        step = tools[index];
        break;
      }
    }
    if (!step) {
      step = {
        key: `t-${event.seq}`,
        seq: event.seq,
        phase: "finished",
        name: event.name,
        summary: event.summary,
        durationMs: null,
        ok: null,
        cancelled: false,
      };
      tools.push(step);
    }
    step.phase = "finished";
    if (event.summary !== null) step.summary = event.summary;
    if (typeof event.durationMs === "number") step.durationMs = event.durationMs;
    if (typeof event.ok === "boolean") step.ok = event.ok;
    step.cancelled = event.cancelled === true;
  }

  return {
    get lastSeq(): number {
      return sequencer.lastSeq;
    },
    apply(event: AskEvent): boolean {
      if (!sequencer.accept(event.seq)) return false;
      if (event.type === "meta") {
        meta = event.meta;
      } else if (event.type === "delta") {
        text += event.text;
      } else if (event.type === "tool") {
        applyTool(event);
      } else if (event.type === "done") {
        finishReason = event.finishReason;
        phase = "done";
      } else {
        error = event;
        phase = event.code === "CANCELLED" ? "cancelled" : "error";
      }
      return true;
    },
    snapshot(): TurnSnapshot {
      return {
        lastSeq: sequencer.lastSeq,
        text,
        phase,
        meta,
        error,
        finishReason,
        tools: tools.map((step) => ({ ...step })),
      };
    },
  };
}
