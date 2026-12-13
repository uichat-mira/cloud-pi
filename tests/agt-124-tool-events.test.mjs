/**
 * AGT-124: visible tool steps on the Ask SSE stream.
 *
 * Server tests run the real Ask service + SSE framing over a deterministic
 * runtime double. The runtime and store are fakes only at their documented
 * boundaries; no model provider or network is involved. Web tests exercise the
 * browser-independent decoder/assembler and the v1-ignore-unknown guarantee.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAskService } from "../src/api/ask-service.mjs";
import {
  hostnameOnly,
  sanitizeToolSummary,
  summarizeToolResult,
  summarizeToolStart,
} from "../src/tool-observation.mjs";
import { createTurnAssembler, decodeAskEvent } from "../web/src/lib/sse.ts";
import { createControllableRuntime, createFakeAskStore, delay } from "./helpers/ask-fixture.mjs";

const SEARCH = "research_web_search";
const READ = "research_read_page";

function parseFrames(text) {
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "" && !block.startsWith(":"))
    .map((block) => {
      const fields = {};
      const dataLines = [];
      for (const line of block.split("\n")) {
        if (line === "" || line.startsWith(":")) continue;
        const index = line.indexOf(":");
        const name = index === -1 ? line : line.slice(0, index);
        const value = index === -1 ? "" : line.slice(index + 1).replace(/^ /, "");
        if (name === "data") dataLines.push(value);
        else fields[name] = value;
      }
      return {
        id: fields.id === undefined ? null : Number(fields.id),
        event: fields.event ?? null,
        data: dataLines.length ? JSON.parse(dataLines.join("\n")) : null,
      };
    });
}

function captureSink() {
  let text = "";
  return {
    get text() {
      return text;
    },
    write(chunk) {
      text += chunk;
    },
    end() {},
  };
}

async function replay(service, runId) {
  const stream = await service.openEvents(runId);
  const sink = captureSink();
  stream.start(sink);
  stream.close();
  return parseFrames(sink.text);
}

async function waitFor(predicate, { turns = 500 } = {}) {
  for (let index = 0; index < turns; index += 1) {
    if (await predicate()) return;
    await delay(1);
  }
  throw new Error("condition was not met");
}

function startService() {
  const store = createFakeAskStore();
  const runtime = createControllableRuntime();
  const service = createAskService({ store, runtime: runtime.runtime, quota: false });
  return { store, runtime, service };
}

test("AGT-124 summaries expose only hostnames and counts, never queries or page text", () => {
  const secretUrl = "https://user:pass@www.news.example.com:8443/private/path?token=abc123#frag";
  assert.equal(hostnameOnly(secretUrl), "news.example.com");
  assert.equal(hostnameOnly("file:///etc/passwd"), null);
  assert.equal(hostnameOnly("not a url"), null);

  assert.equal(summarizeToolStart({ url: secretUrl }), "打开 news.example.com");
  // A search query is never forwarded into a summary.
  assert.equal(summarizeToolStart({ query: "private acquisition rumors", maxResults: 5 }), null);

  assert.equal(summarizeToolResult({ status: "ok", count: 3, results: [{ title: "secret" }] }), "已获 3 条结果");
  assert.equal(
    summarizeToolResult({ status: "ok", finalUrl: "https://www.example.org/a?b=private#x" }),
    "已读取 example.org",
  );
  assert.equal(summarizeToolResult({ status: "error", error: { code: "blocked_url" } }, { ok: false }), "调用失败");

  const long = sanitizeToolSummary("x".repeat(1_000));
  assert.equal(long.length, 160);
});

test("AGT-124 streams ordered started/finished tool events without leaking raw arguments", async () => {
  const { store, runtime, service } = startService();
  const created = await service.create({ prompt: "查一下今天的新闻" });
  const handle = await runtime.nextRun();

  handle.onEvent({
    type: "tool_call",
    tool: SEARCH,
    toolCallId: "call-search-1",
    summary: "正在搜索",
    // A misbehaving producer must not get these raw fields onto the wire.
    input: { query: "private acquisition rumors" },
  });
  await delay(1);
  handle.onEvent({
    type: "tool_result",
    tool: SEARCH,
    toolCallId: "call-search-1",
    status: "ok",
    durationMs: 321,
    summary: "已获 2 条结果",
    content: [{ type: "text", text: "full page body that must never appear" }],
  });
  handle.emit("答案");
  handle.finish({ text: "答案", durationMs: 400 });

  await waitFor(async () => store.runs.get(created.runId)?.status === "done");
  const frames = await replay(service, created.runId);
  const events = frames.filter((frame) => typeof frame.event === "string");

  assert.deepEqual(
    events.map((frame) => frame.event),
    ["meta", "tool", "tool", "delta", "done"],
  );
  assert.deepEqual(
    events.map((frame) => frame.id),
    [1, 2, 3, 4, 5],
  );
  assert.equal(events[0].data.v, 2, "tool events require the v2 protocol marker");

  const [started, finished] = events.filter((frame) => frame.event === "tool");
  assert.equal(started.data.phase, "started");
  assert.equal(started.data.name, SEARCH);
  assert.equal(started.data.summary, "正在搜索");
  assert.equal(finished.data.phase, "finished");
  assert.equal(finished.data.name, SEARCH);
  assert.equal(finished.data.ok, true);
  assert.equal(finished.data.durationMs, 321);
  assert.equal(finished.data.summary, "已获 2 条结果");

  const answer = events
    .filter((frame) => frame.event === "delta")
    .map((frame) => frame.data.text)
    .join("");
  assert.equal(answer, "答案", "tool events must not be folded into the answer text");

  const wire = JSON.stringify(frames);
  for (const forbidden of ["private acquisition rumors", "full page body", "call-search-1"]) {
    assert.equal(wire.includes(forbidden), false, `SSE must not expose ${forbidden}`);
  }
});

test("AGT-124 cancelling a run closes an in-flight tool step as cancelled before the terminal error", async () => {
  const { store, runtime, service } = startService();
  const created = await service.create({ prompt: "打开这个页面" });
  const handle = await runtime.nextRun();

  handle.onEvent({
    type: "tool_call",
    tool: READ,
    toolCallId: "call-read-1",
    summary: "打开 example.com",
    input: { url: "https://example.com/private?token=secret" },
  });
  await delay(1);

  await service.cancel(created.runId);
  await waitFor(async () => store.runs.get(created.runId)?.status === "cancelled");

  const frames = await replay(service, created.runId);
  const events = frames.filter((frame) => typeof frame.event === "string");
  const toolFrames = events.filter((frame) => frame.event === "tool");
  assert.equal(toolFrames.length, 2);

  const finished = toolFrames[1];
  assert.equal(finished.data.phase, "finished");
  assert.equal(finished.data.name, READ);
  assert.equal(finished.data.ok, false);
  assert.equal(finished.data.cancelled, true);
  assert.equal(finished.data.summary, "已取消");
  assert.equal(typeof finished.data.durationMs, "number");

  const errorIndex = events.findIndex((frame) => frame.event === "error");
  const finishedIndex = events.indexOf(finished);
  assert.ok(finishedIndex < errorIndex, "the tool step must converge before the terminal error");
  assert.equal(events[errorIndex].data.code, "CANCELLED");
  assert.equal(events.at(-1).event, "error", "the terminal frame stays last");
});

test("AGT-124 the decoder and assembler render tool steps without disturbing text", () => {
  const frames = [
    { event: "meta", data: '{"v":2,"runId":"r-1","seq":1}' },
    { event: "tool", data: '{"seq":2,"phase":"started","name":"research_web_search","summary":"正在搜索"}' },
    { event: "delta", data: '{"seq":3,"text":"你"}' },
    { event: "tool", data: '{"seq":4,"phase":"finished","name":"research_web_search","ok":true,"durationMs":10,"summary":"已获 1 条结果"}' },
    { event: "delta", data: '{"seq":5,"text":"好"}' },
    { event: "done", data: '{"seq":6,"finishReason":"stop","usage":null}' },
  ];
  const events = frames.map((frame) => decodeAskEvent({ id: String(JSON.parse(frame.data).seq), event: frame.event, data: frame.data }));
  assert.ok(events.every(Boolean));

  const assembler = createTurnAssembler(0);
  for (const event of events) assembler.apply(event);
  const snapshot = assembler.snapshot();
  assert.equal(snapshot.text, "你好");
  assert.equal(snapshot.phase, "done");
  assert.equal(snapshot.tools.length, 1);
  assert.equal(snapshot.tools[0].phase, "finished");
  assert.equal(snapshot.tools[0].ok, true);
  assert.equal(snapshot.tools[0].summary, "已获 1 条结果");
});

test("AGT-124 a v1 client that ignores the unknown tool event still gets the full answer", () => {
  const frames = [
    { event: "meta", data: '{"v":2,"runId":"r-1","seq":1}' },
    { event: "tool", data: '{"seq":2,"phase":"started","name":"research_web_search"}' },
    { event: "delta", data: '{"seq":3,"text":"答案"}' },
    { event: "tool", data: '{"seq":4,"phase":"finished","name":"research_web_search","ok":true}' },
    { event: "done", data: '{"seq":5,"finishReason":"stop","usage":null}' },
  ];

  // Model the v1 client: its decoder only knows the four v1 event types and
  // therefore ignores `tool` without crashing.
  const v1Known = new Set(["meta", "delta", "done", "error"]);
  const assembler = createTurnAssembler(0);
  for (const frame of frames) {
    if (!v1Known.has(frame.event)) continue;
    const event = decodeAskEvent({ id: String(JSON.parse(frame.data).seq), event: frame.event, data: frame.data });
    assert.ok(event);
    assembler.apply(event);
  }
  const snapshot = assembler.snapshot();
  assert.equal(snapshot.text, "答案");
  assert.equal(snapshot.phase, "done");
  assert.equal(snapshot.error, null);

  // A genuinely unknown event type is still ignored rather than parsed.
  assert.equal(decodeAskEvent({ id: "1", event: "future", data: '{"seq":1}' }), null);
});
