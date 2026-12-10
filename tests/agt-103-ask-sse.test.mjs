/**
 * AGT-103: POST /v1/ask + SSE event stream.
 *
 * Everything here runs against the real loopback HTTP server. Only the B2
 * event store and the B1 runtime are deterministic fixtures, exactly as the
 * Issue requires, so the suite proves the HTTP/SSE contract without the
 * unmerged AGT-102 store or any external network.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createManagementApi } from "../src/api/index.mjs";
import {
  createAutoRuntime,
  createControllableRuntime,
  createFakeAskStore,
  delay,
  openSse,
} from "./helpers/ask-fixture.mjs";

const RUN_ID = /^r-\d{8}T\d{6}-[a-z0-9]{6}$/;

async function startHarness(t, options = {}) {
  const store = options.store ?? createFakeAskStore({ now: options.now });
  const scheduler = { async listSchedules() { return []; } };
  const api = createManagementApi({
    scheduler,
    host: "127.0.0.1",
    port: 0,
    env: {},
    logger: options.logger ?? { info() {}, warn() {} },
    shutdownTimeoutMs: 300,
    askStore: store,
    askRuntime: options.runtime,
    askAccountId: options.accountId ?? "owner-account",
    askDetachGraceMs: options.detachGraceMs,
    askHeartbeatMs: options.heartbeatMs,
    askIdempotencyWindowMs: options.idempotencyWindowMs,
    now: options.now,
  });
  const address = await api.start();
  t.after(async () => {
    await api.stop().catch(() => {});
  });

  const request = async (method, path, body, { headers = {}, timeoutMs = 5_000 } = {}) => {
    const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      init.headers["content-type"] ??= "application/json";
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const response = await fetch(new URL(path, address.url), init);
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, body: json, text };
  };

  return { api, store, address, request };
}

function eventsUrl(address, runId) {
  return `${address.url}/ask/${runId}/events`;
}

async function waitForStatus(request, runId, statuses, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await request("GET", `/v1/ask/${runId}`);
    if (statuses.includes(last.body?.data?.status)) return last;
    await delay(10);
  }
  throw new Error(`run ${runId} did not reach ${statuses.join("/")} (last=${last?.body?.data?.status})`);
}

test("AGT-103 POST /v1/ask returns 202 and dedupes clientRequestId for 10 minutes", async (t) => {
  let current = Date.parse("2026-12-10T12:00:00.000Z");
  const now = () => new Date(current);
  const harness = await startHarness(t, { runtime: createAutoRuntime({ text: "hello" }), now });

  const first = await harness.request("POST", "/v1/ask", { prompt: "你好", clientRequestId: "retry-1" });
  assert.equal(first.status, 202);
  const created = first.body.data;
  assert.match(created.runId, RUN_ID);
  assert.equal(created.eventsUrl, `/v1/ask/${created.runId}/events`);
  assert.ok(["queued", "running", "done"].includes(created.status));

  const repeated = await harness.request("POST", "/v1/ask", { prompt: "你好", clientRequestId: "retry-1" });
  assert.equal(repeated.status, 202);
  assert.equal(repeated.body.data.runId, created.runId);
  assert.equal(repeated.body.data.reused, true);
  assert.equal(harness.store.runs.size, 1);

  current += 9 * 60_000;
  const withinWindow = await harness.request("POST", "/v1/ask", { prompt: "你好", clientRequestId: "retry-1" });
  assert.equal(withinWindow.body.data.runId, created.runId);
  assert.equal(harness.store.runs.size, 1);

  current += 2 * 60_000;
  const afterWindow = await harness.request("POST", "/v1/ask", { prompt: "你好", clientRequestId: "retry-1" });
  assert.notEqual(afterWindow.body.data.runId, created.runId);
  assert.equal(harness.store.runs.size, 2);
});

test("AGT-103 POST /v1/ask validates prompt and options with INVALID_REQUEST", async (t) => {
  const harness = await startHarness(t, { runtime: createAutoRuntime() });
  const cases = [
    undefined,
    [],
    {},
    { prompt: "" },
    { prompt: "   " },
    { prompt: "x".repeat(32_769) },
    { prompt: "ok", maxOutputTokens: 0 },
    { prompt: "ok", maxOutputTokens: 4_097 },
    { prompt: "ok", maxOutputTokens: "10" },
    { prompt: "ok", maxOutputTokens: 1.5 },
    { prompt: "ok", clientRequestId: "" },
    { prompt: "ok", clientRequestId: "x".repeat(129) },
    { prompt: "ok", clientRequestId: 123 },
  ];
  for (const body of cases) {
    const response = await harness.request("POST", "/v1/ask", body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.match(response.body.error.code, /^invalid_request$/i);
  }

  const valid = await harness.request("POST", "/v1/ask", { prompt: "ok", maxOutputTokens: 1 });
  assert.equal(valid.status, 202);
  assert.match(valid.body.data.runId, RUN_ID);

  // A near-limit CJK prompt is ~90KB of UTF-8, larger than the management
  // API's 64KB control-body cap but valid for Ask.
  const large = await harness.request("POST", "/v1/ask", { prompt: "研".repeat(30_000) });
  assert.equal(large.status, 202);
  assert.match(large.body.data.runId, RUN_ID);
});

test("AGT-103 streams delta frames incrementally with continuous seq and no compression", async (t) => {
  const runtime = createControllableRuntime();
  const harness = await startHarness(t, { runtime: runtime.runtime });
  const created = await harness.request("POST", "/v1/ask", { prompt: "stream please" });
  assert.equal(created.status, 202);
  const runId = created.body.data.runId;

  const client = await openSse({ url: eventsUrl(harness.address, runId) });
  t.after(() => client.close());

  const contentType = client.headers["content-type"] ?? "";
  assert.match(contentType, /^text\/event-stream; charset=utf-8$/i);
  assert.equal(client.headers["cache-control"], "no-store");
  assert.equal(client.headers["x-accel-buffering"], "no");
  assert.equal(client.headers["content-encoding"], undefined);

  const meta = await client.waitForSeq(1);
  assert.equal(meta.event, "meta");
  assert.equal(meta.data.seq, 1);

  const handle = await runtime.nextRun();
  assert.equal(handle.prompt, "stream please");

  await delay(5);
  handle.emit("你");
  const firstDelta = await client.waitForSeq(2);
  assert.equal(firstDelta.event, "delta");
  assert.equal(firstDelta.data.text, "你");
  const firstDeltaAt = firstDelta.at;

  const beforeSecond = Date.now();
  await delay(5);
  handle.emit("好");
  const secondDelta = await client.waitForSeq(3);
  assert.equal(secondDelta.data.text, "好");
  assert.ok(secondDelta.at >= beforeSecond, "second delta must arrive only after the first frame was consumed");

  await delay(5);
  handle.emit("！");
  const thirdDelta = await client.waitForSeq(4);
  assert.equal(thirdDelta.data.text, "！");
  const lastDeltaAt = thirdDelta.at;

  handle.finish({ text: "你好！", durationMs: 42 });
  const done = await client.waitForEvent("done");
  assert.equal(done.id, 5);
  assert.equal(done.data.seq, 5);
  assert.equal(done.data.finishReason, "stop");
  assert.equal(done.data.usage.inputTokens, 3);
  await client.waitForEnd();

  const events = client.frames.filter((frame) => typeof frame.event === "string");
  assert.deepEqual(events.map((frame) => frame.id), [1, 2, 3, 4, 5]);
  assert.equal(events.filter((frame) => frame.event === "done").length, 1);
  assert.equal(events.at(-1).event, "done");
  assert.ok(firstDeltaAt < lastDeltaAt, "first frame must arrive before the last frame");

  const answer = events.filter((frame) => frame.event === "delta").map((frame) => frame.data.text).join("");
  assert.equal(answer, "你好！");

  const final = await harness.request("GET", `/v1/ask/${runId}`);
  assert.equal(final.body.data.status, "done");
  assert.equal(final.body.data.answer, "你好！");
  assert.equal(final.body.data.lastEventSeq, 5);
});

test("AGT-103 Last-Event-ID and POST since replay only later events", async (t) => {
  const runtime = createControllableRuntime();
  const harness = await startHarness(t, { runtime: runtime.runtime });
  const created = await harness.request("POST", "/v1/ask", { prompt: "replay" });
  const runId = created.body.data.runId;

  const first = await openSse({ url: eventsUrl(harness.address, runId) });
  const handle = await runtime.nextRun();
  await first.waitForSeq(1);
  handle.emit("A");
  await first.waitForSeq(2);
  handle.finish({ text: "A" });
  await first.waitForEvent("done");
  await first.waitForEnd();
  first.close();

  const resumed = await openSse({
    url: eventsUrl(harness.address, runId),
    headers: { "last-event-id": "2" },
  });
  t.after(() => resumed.close());
  const replayed = await resumed.waitForEvent("done");
  assert.equal(replayed.id, 3);
  const replayedEvents = resumed.frames.filter((frame) => typeof frame.event === "string");
  assert.deepEqual(replayedEvents.map((frame) => frame.id), [3]);
  assert.equal(replayedEvents.some((frame) => frame.event === "delta"), false);

  const posted = await openSse({
    url: eventsUrl(harness.address, runId),
    method: "POST",
    body: { since: 2 },
  });
  t.after(() => posted.close());
  const postedDone = await posted.waitForEvent("done");
  assert.equal(postedDone.id, 3);
  assert.deepEqual(
    posted.frames.filter((frame) => typeof frame.event === "string").map((frame) => frame.id),
    [3],
  );

  const beyond = await openSse({
    url: eventsUrl(harness.address, runId),
    headers: { "last-event-id": "999" },
  });
  t.after(() => beyond.close());
  await beyond.waitForEnd();
  assert.equal(beyond.frames.filter((frame) => typeof frame.event === "string").length, 0);

  const badHeader = await harness.request("GET", `/v1/ask/${runId}/events`, undefined, {
    headers: { "last-event-id": "not-a-number" },
  });
  assert.equal(badHeader.status, 400);
  assert.match(badHeader.body.error.code, /^invalid_request$/i);

  const badBody = await harness.request("POST", `/v1/ask/${runId}/events`, { since: -1 });
  assert.equal(badBody.status, 400);
});

test("AGT-103 terminal is unique and cancel emits CANCELLED exactly once", async (t) => {
  const runtime = createControllableRuntime();
  const harness = await startHarness(t, { runtime: runtime.runtime });
  const created = await harness.request("POST", "/v1/ask", { prompt: "cancel me" });
  const runId = created.body.data.runId;

  const client = await openSse({ url: eventsUrl(harness.address, runId) });
  t.after(() => client.close());
  await client.waitForSeq(1);
  const handle = await runtime.nextRun();
  handle.emit("partial");
  await client.waitForSeq(2);

  const cancelled = await harness.request("POST", `/v1/ask/${runId}/cancel`);
  assert.equal(cancelled.status, 202);
  assert.equal(cancelled.body.data.status, "cancelled");

  const error = await client.waitForEvent("error");
  assert.equal(error.data.code, "CANCELLED");
  assert.equal(error.data.retryable, false);
  await client.waitForEnd();
  await delay(20);

  const events = client.frames.filter((frame) => typeof frame.event === "string");
  assert.equal(events.filter((frame) => frame.event === "done").length, 0);
  assert.equal(events.filter((frame) => frame.event === "error").length, 1);

  const final = await harness.request("GET", `/v1/ask/${runId}`);
  assert.equal(final.body.data.status, "cancelled");
  assert.equal(final.body.data.finishReason, "cancelled");
  assert.equal(final.body.data.cancelledBy, "client");

  const again = await harness.request("POST", `/v1/ask/${runId}/cancel`);
  assert.equal(again.status, 202);
  assert.equal(again.body.data.status, "cancelled");
});

test("AGT-103 disconnect within grace reconnects, beyond grace cancels", async (t) => {
  const runtime = createControllableRuntime();
  const harness = await startHarness(t, { runtime: runtime.runtime, detachGraceMs: 150 });
  const created = await harness.request("POST", "/v1/ask", { prompt: "detach" });
  const runId = created.body.data.runId;

  const first = await openSse({ url: eventsUrl(harness.address, runId) });
  await first.waitForSeq(1);
  const handle = await runtime.nextRun();
  handle.emit("A");
  await first.waitForSeq(2);
  first.close();

  await delay(30);
  assert.equal(typeof harness.store.runs.get(runId).detachedAt, "string", "disconnect must mark detached");
  const resumed = await openSse({
    url: eventsUrl(harness.address, runId),
    headers: { "last-event-id": "2" },
  });
  t.after(() => resumed.close());
  await delay(160);
  assert.equal(harness.store.runs.get(runId).detachedAt, null, "reconnect must clear detachedAt");
  const alive = await harness.request("GET", `/v1/ask/${runId}`);
  assert.ok(["running", "queued"].includes(alive.body.data.status), "reconnect must cancel the detach timer");

  handle.emit("B");
  const next = await resumed.waitForSeq(3);
  assert.equal(next.data.text, "B");
  handle.finish({ text: "AB" });
  await resumed.waitForEvent("done");
  await resumed.waitForEnd();
  const done = await harness.request("GET", `/v1/ask/${runId}`);
  assert.equal(done.body.data.status, "done");
  assert.equal(done.body.data.answer, "AB");

  // A second run that stays disconnected long enough is cancelled.
  const second = await harness.request("POST", "/v1/ask", { prompt: "detach expires" });
  const secondId = second.body.data.runId;
  const secondClient = await openSse({ url: eventsUrl(harness.address, secondId) });
  await secondClient.waitForSeq(1);
  await runtime.nextRun();
  secondClient.close();
  const cancelled = await waitForStatus(harness.request, secondId, ["cancelled"]);
  assert.equal(cancelled.body.data.cancelledBy, "disconnect");
});

test("AGT-103 rejects foreign runs, traversal and malformed ids", async (t) => {
  const store = createFakeAskStore();
  const foreignId = "r-20261210T120000-abcdef";
  store.seedRun({ accountId: "other-account", runId: foreignId, status: "running" });
  const harness = await startHarness(t, { store, runtime: createAutoRuntime() });

  for (const path of [
    `/v1/ask/${foreignId}`,
    `/v1/ask/${foreignId}/events`,
  ]) {
    const response = await harness.request("GET", path);
    assert.equal(response.status, 404, path);
    assert.equal(response.body.error.code, "not_found");
  }
  const cancelForeign = await harness.request("POST", `/v1/ask/${foreignId}/cancel`);
  assert.equal(cancelForeign.status, 404);

  for (const path of [
    "/v1/ask/%2e%2e",
    "/v1/ask/%2e%2e%2f%2e%2e%2fetc/events",
    "/v1/ask/not-a-run-id",
  ]) {
    const response = await harness.request("GET", path);
    assert.ok([400, 404].includes(response.status), `${path} -> ${response.status}`);
    assert.match(response.body.error.code, /^(invalid_request|not_found)$/);
  }
  const cancelBad = await harness.request("POST", "/v1/ask/not-a-run-id/cancel");
  assert.ok([400, 404].includes(cancelBad.status));
});

test("AGT-103 heartbeats are comments and never consume seq", async (t) => {
  const runtime = createControllableRuntime();
  const harness = await startHarness(t, { runtime: runtime.runtime, heartbeatMs: 30 });
  const created = await harness.request("POST", "/v1/ask", { prompt: "heartbeat" });
  const runId = created.body.data.runId;

  const client = await openSse({ url: eventsUrl(harness.address, runId) });
  t.after(() => client.close());
  await client.waitForSeq(1);
  const handle = await runtime.nextRun();

  const ping = await client.waitFor((frame) => typeof frame.comment === "string", 1_000);
  assert.equal(ping.comment, "ping");
  assert.equal(ping.id, null);

  handle.emit("x");
  const delta = await client.waitForSeq(2);
  assert.equal(delta.data.text, "x");
  handle.finish({ text: "x" });
  const done = await client.waitForEvent("done");
  assert.equal(done.id, 3);
  await client.waitForEnd();
  assert.deepEqual(
    client.frames.filter((frame) => typeof frame.event === "string").map((frame) => frame.id),
    [1, 2, 3],
  );
});
