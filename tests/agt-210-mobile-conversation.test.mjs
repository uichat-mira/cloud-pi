import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildApplicationManifest } from "../src/mira/application.mjs";
import { createControllableRuntime, openSse } from "./helpers/ask-fixture.mjs";
import { example, startMobileServer } from "./helpers/mobile-conversation.mjs";
import { verifyAskIsolation } from "./helpers/agt210-ask.mjs";
import { PNG_BYTES } from "./helpers/vision-fixture.mjs";

function fixture(name) {
  return JSON.parse(readFileSync(new URL("./fixtures/mobile-conversation/" + name + ".json", import.meta.url), "utf8"));
}

const { legacy, native, dialogOnly } = fixture("services");
const wire = fixture("wire");

test("AGT-210 only the established HTTP service is published beside ask", () => {
  const manifest = buildApplicationManifest(example);
  assert.deepEqual(manifest.services.map((s) => s.serviceId).sort(), ["ask", "conversation"]);
  assert.deepEqual(manifest.services.find((s) => s.serviceId === "conversation"), legacy);
  for (const candidate of [native, dialogOnly]) {
    for (const key of ["serviceId", "resource", "targets", "scopes"]) {
      assert.deepEqual(candidate[key], legacy[key]);
    }
    assert.equal(candidate.type, "agent");
    assert.deepEqual(candidate.protocol, { ...legacy.protocol, name: "conversation" });
  }
  assert.deepEqual(dialogOnly.capabilities.map((c) => c.id), ["conversation"]);
  assert.deepEqual(native.capabilities[0], dialogOnly.capabilities[0]);
});

test("AGT-210 sharing an account does not make ask and conversation tickets interchangeable", async (t) => {
  const { origin, token, close } = await startMobileServer();
  t.after(close);
  await verifyAskIsolation({
    origin,
    conversationToken: "Bearer " + token().token,
    askToken: "Bearer " + token({ serviceId: "ask" }).token,
  });
});

// Replay the public examples against an ephemeral server. Bind only IDs created
// by this test. No stored bearer, account directory or live model is required.
async function setup(t) {
  const model = createControllableRuntime();
  const { origin, token, close } = await startMobileServer({ runtime: model.runtime });
  t.after(close);
  const authorization = "Bearer " + token().token;
  const bindings = new Map();
  function url(step) {
    let path = step.path;
    for (const [sample, actual] of bindings) path = path.replace(sample, actual);
    return origin + path;
  }
  async function request(step, body = step.body) {
    const headers = { authorization };
    if (body !== undefined && !(body instanceof FormData)) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(body);
    }
    const response = await fetch(url(step), {
      method: step.method, headers, body, redirect: "error", signal: AbortSignal.timeout(5_000),
    });
    const payload = await response.json();
    assert.equal(response.status, step.status, step.method + " " + step.path);
    assert.equal(payload.ok, step.response.ok);
    if (!payload.ok) {
      assert.equal(payload.error.code, step.response.error.code);
      return payload.error;
    }
    for (const key of ["conversationId", "runId", "attachmentId"]) {
      const sample = step.response.data[key];
      if (!sample) continue;
      assert.ok(payload.data[key]);
      if (bindings.has(sample)) assert.equal(payload.data[key], bindings.get(sample));
      else bindings.set(sample, payload.data[key]);
    }
    return payload.data;
  }
  async function stream(step) {
    const client = await openSse({ url: url(step), headers: { authorization }, method: step.method, body: step.body });
    t.after(() => client.close());
    assert.equal(client.res.statusCode, step.status);
    assert.match(client.headers["content-type"], /^text\/event-stream/);
    return client;
  }
  // The terminal frame and assistant message precede the final thread write.
  // Each scenario creates a fresh thread and completes exactly one turn.
  async function waitForTurn(runId) {
    let thread = await request(wire.thread);
    for (let i = 0; i < 100 && thread.turnCount === 0; i++) {
      await delay(20);
      thread = await request(wire.thread);
    }
    assert.equal(thread.turnCount, 1);
    assert.equal(thread.lastRunId, runId);
  }
  return { request, stream, model, waitForTurn };
}

function checkFrames(frames, expected) {
  const events = frames.filter((f) => f.event);
  assert.deepEqual(
    events.map((f) => [f.id, f.event, f.data.seq]),
    expected.map((f) => [f.id, f.event, f.data.seq]),
  );
  for (const [index, frame] of events.entries()) {
    assert.equal(frame.id, frame.data.seq);
    const data = expected[index].data;
    for (const key of ["text", "finishReason", "code", "retryable", "v"]) {
      if (key in data) assert.equal(frame.data[key], data[key]);
    }
  }
}

test("AGT-210 conversation-only client switches threads and resumes from the last delivered sequence", async (t) => {
  const { request, stream, model, waitForTurn } = await setup(t);
  const first = await request(wire.create);
  const second = await request(wire.createSecond);
  assert.notEqual(first.conversationId, second.conversationId);
  const list = await request(wire.list);
  assert.deepEqual(
    new Set(list.conversations.map((item) => item.conversationId)),
    new Set([first.conversationId, second.conversationId]),
  );
  assert.equal((await request(wire.thread)).title, first.title);
  await request(wire.invalid);

  const run = await request(wire.send);
  assert.equal(run.eventsUrl, "/v1/ask/" + run.runId + "/events");
  const handle = await model.nextRun();
  const initial = await stream(wire.stream);
  await initial.waitForSeq(1);
  handle.emit("山");
  await initial.waitForSeq(wire.resume.body.since);
  initial.close();
  handle.emit("海");
  handle.finish();
  const resumed = await stream(wire.resume);
  await resumed.waitForEnd();
  checkFrames(resumed.frames, wire.resume.events);
  checkFrames([...initial.frames, ...resumed.frames], wire.stream.events);
  assert.equal(model.handles.length, 1);
  await waitForTurn(run.runId);
  const result = await request(wire.terminal);
  assert.equal(result.status, "done");
  assert.equal(result.answer, wire.terminal.response.data.answer);
  const other = await request(wire.secondHistory);
  assert.deepEqual(other.messages, []);

  const history = await request(wire.history);
  const turns = (messages) => messages.map(({ role, content, status }) => [role, content, status]);
  assert.deepEqual(turns(history.messages), turns(wire.history.response.data.messages));
});

test("AGT-210 optional operations and explicit cancellation use the conversation ticket", async (t) => {
  const { request, stream, model, waitForTurn } = await setup(t);
  await request(wire.create);
  assert.deepEqual(await request(wire.models), wire.models.response.data);
  assert.equal((await request(wire.chooseModel)).modelId, wire.chooseModel.body.modelId);
  assert.deepEqual(await request(wire.memory), wire.memory.response.data);

  const { field, filename, contentType } = wire.upload.multipart;
  const form = new FormData();
  form.append(field, new Blob([PNG_BYTES], { type: contentType }), filename);
  const file = await request(wire.upload, form);
  assert.equal(file.mimeType, contentType);
  const run = await request(wire.sendImage, { ...wire.sendImage.body, attachmentIds: [file.attachmentId] });
  assert.deepEqual(run.attachmentIds, [file.attachmentId]);
  await model.nextRun();
  assert.equal((await request(wire.cancel)).status, "cancelled");
  const stopped = await stream(wire.cancelledStream);
  await stopped.waitForEnd();
  checkFrames(stopped.frames, wire.cancelledStream.events);
  await waitForTurn(run.runId);
  assert.equal((await request(wire.cancelled)).status, "cancelled");
});
