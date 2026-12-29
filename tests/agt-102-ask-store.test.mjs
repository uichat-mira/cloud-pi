/**
 * AGT-102: account-isolated Ask run event log + lifecycle state machine.
 *
 * The tests use throwaway temp directories only; nothing is written inside the
 * repository. Restart recovery is exercised with a real child process that is
 * SIGKILLed mid-run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createAskService } from "../src/api/ask-service.mjs";
import { createControllableRuntime } from "./helpers/ask-fixture.mjs";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASK_DEFAULTS,
  ASK_ERROR,
  ASK_FINISH_REASON,
  ASK_STATUS,
  createAskStore,
  generateAskRunId,
  isValidAccountId,
  isValidAskRunId,
  resolveAskRoot,
} from "../src/ask/store.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CHILD = join(HERE, "helpers", "ask-run-child.mjs");
const ACCOUNT = "acct_alpha";
const RUN = "r-20261210T124501-a1b2c3";

async function tempState(t, options = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), "cloud-pi-ask-"));
  t.after(async () => {
    await store.flush();
    await rm(stateDir, { recursive: true, force: true });
  });
  const store = createAskStore({ stateDir, eventFlushIntervalMs: 5, ...options });
  return { stateDir, store };
}

function askDir(stateDir, accountId = ACCOUNT, runId = RUN) {
  return join(stateDir, "ask", accountId, runId);
}

async function readJsonl(file) {
  const raw = await readFile(file, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

function rejectsWith(code) {
  return (error) => {
    assert.equal(error?.code, code, error?.message);
    return true;
  };
}

async function appendDeltas(store, count = 5) {
  for (let index = 1; index <= count; index += 1) {
    await store.appendEvent(ACCOUNT, RUN, {
      type: "delta",
      data: { text: `t${index}` },
    });
  }
}

function runChild(stateDir, accountId, runId) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CHILD, stateDir, accountId, runId], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolvePromise({ code, signal, stdout, stderr }));
  });
}

test("AGT-102: run id / account id validation and contract defaults", () => {
  assert.equal(isValidAskRunId(RUN), true);
  assert.equal(isValidAskRunId("r-20261210T124501-ABCDEF"), false);
  assert.equal(isValidAskRunId("r-20261210T124501-abcde"), false);
  assert.equal(isValidAskRunId("r-20261210T124501-aa..aa"), false);
  assert.equal(isValidAccountId(ACCOUNT), true);
  assert.equal(isValidAccountId("id:acct@example"), true);
  assert.equal(isValidAccountId(".."), false);
  assert.equal(isValidAccountId("a/../b"), false);
  assert.equal(isValidAccountId("a\\b"), false);

  const generated = generateAskRunId({ now: new Date("2026-12-10T12:45:01.000Z") });
  assert.match(generated, /^r-20261210T124501-[a-z0-9]{6}$/);
  assert.deepEqual(resolveAskRoot({ stateDir: "/tmp/state", env: {} }), resolve("/tmp/state/ask"));
  assert.equal(ASK_DEFAULTS.eventRetentionMs, 24 * 60 * 60 * 1000);
  assert.equal(ASK_DEFAULTS.maxEventBytes, 2 * 1024 * 1024);
});

test("AGT-102: createAskRun rejects missing account, bad ids and traversal", async (t) => {
  const { stateDir, store } = await tempState(t);

  await assert.rejects(store.createAskRun({ runId: RUN }), rejectsWith(ASK_ERROR.INVALID_ACCOUNT_ID));
  await assert.rejects(
    store.createAskRun({ accountId: "", runId: RUN }),
    rejectsWith(ASK_ERROR.INVALID_ACCOUNT_ID),
  );
  await assert.rejects(
    store.createAskRun({ accountId: "..", runId: RUN }),
    rejectsWith(ASK_ERROR.INVALID_ACCOUNT_ID),
  );
  await assert.rejects(
    store.createAskRun({ accountId: "a/../b", runId: RUN }),
    rejectsWith(ASK_ERROR.INVALID_ACCOUNT_ID),
  );
  await assert.rejects(
    store.createAskRun({ accountId: ACCOUNT, runId: "r-20261210T124501-aa..aa" }),
    rejectsWith(ASK_ERROR.INVALID_RUN_ID),
  );

  const record = await store.createAskRun({ accountId: ACCOUNT, runId: RUN });
  assert.equal(record.runId, RUN);
  assert.equal(record.accountId, ACCOUNT);
  assert.equal(record.status, ASK_STATUS.QUEUED);
  assert.equal(record.answer, null);
  assert.equal(record.finishReason, null);
  assert.equal(record.usage, null);
  assert.equal(record.lastEventSeq, 0);
  assert.equal(record.detachedAt, null);
  assert.equal(record.cancelledBy, null);
  assert.equal(record.startedAt, null);
  assert.equal(record.endedAt, null);
  assert.ok(record.createdAt);

  const onDisk = JSON.parse(await readFile(join(askDir(stateDir), "run.json"), "utf8"));
  assert.deepEqual(onDisk, record);

  await assert.rejects(
    store.createAskRun({ accountId: ACCOUNT, runId: RUN }),
    rejectsWith(ASK_ERROR.CONFLICT),
  );

  // The same run id under another account is a different, isolated run.
  const other = await store.createAskRun({ accountId: "acct_beta", runId: RUN });
  assert.equal(other.accountId, "acct_beta");
  assert.equal((await store.readAskRun(ACCOUNT, RUN)).accountId, ACCOUNT);
});

test("AGT-102: five appends produce JSONL seq 1..5 with no holes", async (t) => {
  const { stateDir, store } = await tempState(t);
  await store.createAskRun({ accountId: ACCOUNT, runId: RUN });
  await appendDeltas(store, 5);

  const eventsFile = join(askDir(stateDir), "events.jsonl");
  const events = await readJsonl(eventsFile);
  assert.equal(events.length, 5);
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4, 5]);
  for (const event of events) {
    assert.equal(event.type, "delta");
    assert.equal(event.data.seq, event.seq);
    assert.ok(!Number.isNaN(Date.parse(event.at)));
    assert.match(event.data.text, /^t[1-5]$/);
  }

  const run = await store.readAskRun(ACCOUNT, RUN);
  assert.equal(run.status, ASK_STATUS.RUNNING);
  assert.equal(run.startedAt, events[0].at);
  assert.equal(run.lastEventSeq, 5);

  // Inspect the final directory after the throttled snapshot has been renamed.
  await store.flush();
  const files = (await readdir(askDir(stateDir))).sort();
  assert.deepEqual(files, ["events.jsonl", "run.json"]);
});

test("AGT-102: readEvents(since) is inclusive and beyond-last is empty", async (t) => {
  const { store } = await tempState(t);
  await store.createAskRun({ accountId: ACCOUNT, runId: RUN });
  await appendDeltas(store, 5);

  assert.deepEqual((await store.readEvents(ACCOUNT, RUN, { since: 3 })).map((e) => e.seq), [3, 4, 5]);
  assert.deepEqual((await store.readEvents(ACCOUNT, RUN, 3)).map((e) => e.seq), [3, 4, 5]);
  assert.deepEqual((await store.readEvents(ACCOUNT, RUN, 6)), []);
  assert.deepEqual((await store.readEvents(ACCOUNT, RUN, { since: 0 })).map((e) => e.seq), [
    1, 2, 3, 4, 5,
  ]);
  await assert.rejects(
    store.readEvents(ACCOUNT, RUN, { since: -1 }),
    rejectsWith(ASK_ERROR.INVALID_REQUEST),
  );
  // Another account must not be able to read this run.
  await assert.rejects(
    store.readEvents("acct_beta", RUN),
    rejectsWith(ASK_ERROR.NOT_FOUND),
  );
});

test("AGT-102: finalize enforces the state machine and persists terminal fields", async (t) => {
  const { stateDir, store } = await tempState(t);
  await store.createAskRun({ accountId: ACCOUNT, runId: RUN });

  await assert.rejects(
    store.finalizeAskRun(ACCOUNT, RUN, { status: ASK_STATUS.DONE, answer: "early" }),
    rejectsWith(ASK_ERROR.INVALID_TRANSITION),
  );

  await store.appendEvent(ACCOUNT, RUN, { type: "meta", data: { v: 1 } });
  await store.appendEvent(ACCOUNT, RUN, { type: "delta", data: { text: "你" } });
  const usage = { inputTokens: 11, outputTokens: 42, usageSource: "provider" };
  const done = await store.finalizeAskRun(ACCOUNT, RUN, {
    status: ASK_STATUS.DONE,
    answer: "你好",
    finishReason: ASK_FINISH_REASON.LENGTH,
    usage,
  });
  assert.equal(done.status, ASK_STATUS.DONE);
  assert.equal(done.finishReason, ASK_FINISH_REASON.LENGTH);
  assert.equal(done.answer, "你好");
  assert.deepEqual(done.usage, usage);
  assert.ok(done.endedAt);
  assert.equal(done.cancelledBy, null);

  const persisted = JSON.parse(await readFile(join(askDir(stateDir), "run.json"), "utf8"));
  assert.equal(persisted.status, ASK_STATUS.DONE);
  assert.equal(persisted.lastEventSeq, 2);

  await assert.rejects(
    store.appendEvent(ACCOUNT, RUN, { type: "delta", data: { text: "late" } }),
    rejectsWith(ASK_ERROR.INVALID_TRANSITION),
  );
  await assert.rejects(
    store.finalizeAskRun(ACCOUNT, RUN, { status: ASK_STATUS.ERROR }),
    rejectsWith(ASK_ERROR.INVALID_TRANSITION),
  );
  await assert.rejects(
    store.finalizeAskRun(ACCOUNT, RUN, { status: "unknown" }),
    rejectsWith(ASK_ERROR.INVALID_TRANSITION),
  );
});

test("AGT-102: cancel and detach fields round-trip", async (t) => {
  const { store } = await tempState(t);
  await store.createAskRun({ accountId: ACCOUNT, runId: RUN });
  await store.appendEvent(ACCOUNT, RUN, { type: "delta", data: { text: "你" } });

  const detachedAt = "2026-12-10T12:45:10.000Z";
  const detached = await store.markDetached(ACCOUNT, RUN, { at: detachedAt });
  assert.equal(detached.detachedAt, detachedAt);
  assert.equal((await store.readAskRun(ACCOUNT, RUN)).detachedAt, detachedAt);

  const reconnected = await store.clearDetached(ACCOUNT, RUN);
  assert.equal(reconnected.detachedAt, null);

  await store.markDetached(ACCOUNT, RUN, { at: detachedAt });
  const cancelled = await store.finalizeAskRun(ACCOUNT, RUN, {
    status: ASK_STATUS.CANCELLED,
    cancelledBy: "disconnect",
  });
  assert.equal(cancelled.status, ASK_STATUS.CANCELLED);
  assert.equal(cancelled.finishReason, ASK_FINISH_REASON.CANCELLED);
  assert.equal(cancelled.cancelledBy, "disconnect");
  assert.equal(cancelled.detachedAt, detachedAt);
  assert.ok(cancelled.endedAt);
});

test("AGT-102: SIGKILL recovery keeps events and marks the interrupted run error", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "cloud-pi-ask-kill-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const outcome = await runChild(stateDir, ACCOUNT, RUN);
  assert.equal(outcome.signal, "SIGKILL", outcome.stderr || `exit code ${outcome.code}`);

  const eventsFile = join(askDir(stateDir), "events.jsonl");
  const onDisk = await readJsonl(eventsFile);
  assert.deepEqual(onDisk.map((event) => event.seq), [1, 2, 3]);
  assert.equal(onDisk[0].type, "meta");
  assert.equal(onDisk[1].data.text, "你");
  assert.equal(onDisk[2].data.text, "好");

  const store = createAskStore({ stateDir });
  const recovered = await store.recoverInterruptedRuns();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].runId, RUN);

  const run = await store.readAskRun(ACCOUNT, RUN);
  assert.equal(run.status, ASK_STATUS.ERROR);
  assert.equal(run.finishReason, ASK_FINISH_REASON.ERROR);
  assert.ok(run.endedAt);
  assert.equal(run.lastEventSeq, 4);

  const events = await store.readEvents(ACCOUNT, RUN, { since: 1 });
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3, 4]);
  assert.equal(events[0].type, "meta");
  assert.equal(events[3].type, "error");
  assert.equal(events[3].data.code, "UPSTREAM_FAILED");

  // Recovery is idempotent: a recovered run is terminal and is never rerun.
  assert.deepEqual(await store.recoverInterruptedRuns(), []);
  assert.equal((await store.readAskRun(ACCOUNT, RUN)).status, ASK_STATUS.ERROR);
});

test("AGT-102: 24h retention prunes events and reports EVENTS_EXPIRED", async (t) => {
  let nowMs = Date.parse("2026-12-10T00:00:00.000Z");
  const { stateDir, store } = await tempState(t, {
    now: () => new Date(nowMs),
    eventFlushIntervalMs: 5,
  });
  await store.createAskRun({ accountId: ACCOUNT, runId: RUN });
  await appendDeltas(store, 5);

  nowMs += 25 * 60 * 60 * 1000;
  const summary = await store.pruneEvents(ACCOUNT, RUN);
  assert.equal(summary.removed, 5);
  assert.equal(summary.retained, 0);
  assert.equal(summary.oldestSeq, null);
  assert.equal(summary.lastEventSeq, 5);

  await assert.rejects(store.readEvents(ACCOUNT, RUN, 1), (error) => {
    assert.equal(error.code, ASK_ERROR.EVENTS_EXPIRED);
    assert.equal(error.details.lastEventSeq, 5);
    assert.equal(error.details.oldestAvailableSeq, 6);
    return true;
  });
  assert.deepEqual(await store.readEvents(ACCOUNT, RUN, 6), []);

  // New events continue at seq 6 and remain readable; the pruned prefix stays expired.
  await store.appendEvent(ACCOUNT, RUN, { type: "delta", data: { text: "after" } });
  assert.deepEqual((await store.readEvents(ACCOUNT, RUN, 6)).map((e) => e.seq), [6]);
  await assert.rejects(store.readEvents(ACCOUNT, RUN, 5), rejectsWith(ASK_ERROR.EVENTS_EXPIRED));

  const raw = await readFile(join(askDir(stateDir), "events.jsonl"), "utf8");
  assert.equal(raw.trim().split("\n").length, 1);
});

test("AGT-102: the 2MB cap keeps the newest events and expires the pruned prefix", async (t) => {
  const nowMs = Date.parse("2026-12-10T00:00:00.000Z");
  const { stateDir, store } = await tempState(t, { now: () => new Date(nowMs) });
  await store.createAskRun({ accountId: ACCOUNT, runId: RUN });

  const payload = "x".repeat(100 * 1024);
  for (let index = 1; index <= 22; index += 1) {
    await store.appendEvent(ACCOUNT, RUN, { type: "delta", data: { text: payload } });
  }

  const eventsFile = join(askDir(stateDir), "events.jsonl");
  const size = (await stat(eventsFile)).size;
  assert.ok(size <= ASK_DEFAULTS.maxEventBytes, `events.jsonl is ${size} bytes`);
  const retained = await readJsonl(eventsFile);
  assert.ok(retained.length < 22);
  assert.ok(retained[0].seq > 1, `expected a pruned prefix, got seq ${retained[0].seq}`);
  assert.equal(retained.at(-1).seq, 22);

  await assert.rejects(store.readEvents(ACCOUNT, RUN, 1), rejectsWith(ASK_ERROR.EVENTS_EXPIRED));
  const fromOldest = await store.readEvents(ACCOUNT, RUN, retained[0].seq);
  assert.equal(fromOldest[0].seq, retained[0].seq);
  assert.equal(fromOldest.at(-1).seq, 22);
  assert.deepEqual((await store.readEvents(ACCOUNT, RUN, 23)), []);
});

for (const [status, frame] of [
  ["done", { type: "done", data: { finishReason: "length", usage: { outputTokens: 3 } } }],
  ["error", { type: "error", data: { code: "UPSTREAM_FAILED" } }],
  ["cancelled", { type: "error", data: { code: "CANCELLED" } }],
]) {
  test("recovery respects an already durable terminal frame: " + status, async (t) => {
    const { stateDir, store } = await tempState(t);
    await store.createAskRun({ accountId: ACCOUNT, runId: RUN });
    await appendDeltas(store, 2);
    const saved = await store.appendEvent(ACCOUNT, RUN, frame, { answer: "完整结果" });
    assert.equal(saved.data.answer, undefined);
    await store.flush();
    const cold = createAskStore({ stateDir });
    const [result] = await cold.recoverInterruptedRuns();
    assert.equal(result.status, status);
    assert.equal(result.answer, "完整结果");
    if (status === "done") {
      assert.equal(result.finishReason, "length");
      assert.equal(result.usage.outputTokens, 3);
    }
    assert.deepEqual((await cold.readEvents(ACCOUNT, RUN)).map((e) => e.type), ["delta", "delta", frame.type]);
    assert.deepEqual(await cold.recoverInterruptedRuns(), []);
  });
}

test("legacy terminal recovery uses retained deltas when there is no answer checkpoint", async (t) => {
  const { stateDir, store } = await tempState(t);
  await store.createAskRun({ accountId: ACCOUNT, runId: RUN });
  await appendDeltas(store, 2);
  await store.appendEvent(ACCOUNT, RUN, { type: "done", data: { finishReason: "stop" } });
  await store.flush();
  const [result] = await createAskStore({ stateDir }).recoverInterruptedRuns();
  assert.equal(result.answer, "t1t2");
});

test("SSE reconnection clears the persisted detach time on the real store", async (t) => {
  const { store } = await tempState(t);
  const control = createControllableRuntime();
  const ask = createAskService({ store, runtime: control.runtime, accountId: ACCOUNT, quota: false });
  const { runId } = await ask.create({ prompt: "hello" });
  await control.nextRun();
  const stream = await ask.openEvents(runId);
  stream.close();
  assert.ok((await store.readAskRun(ACCOUNT, runId)).detachedAt);
  const resumed = await ask.openEvents(runId);
  try {
    assert.equal((await store.readAskRun(ACCOUNT, runId)).detachedAt, null);
  } finally {
    await ask.cancel(runId);
    resumed.close();
  }
});
