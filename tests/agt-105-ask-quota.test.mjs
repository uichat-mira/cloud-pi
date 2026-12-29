/**
 * AGT-105: Ask admission quotas.
 *
 * The quota module takes an injected clock and never sleeps, so the rate window
 * and the UTC day are advanced by moving the clock, not by waiting. Budget
 * persistence is exercised with a real temp directory and a second instance.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASK_QUOTA_DEFAULTS,
  ASK_QUOTA_ERROR,
  AskQuotaError,
  createAskQuota,
} from "../src/ask/quota.mjs";
import { createAskService } from "../src/api/ask-service.mjs";
import { ApiError } from "../src/api/contracts.mjs";
import {
  createAutoRuntime,
  createControllableRuntime,
  createFakeAskStore,
} from "./helpers/ask-fixture.mjs";

function fakeClock(startIso = "2026-12-10T00:00:00.000Z") {
  let ms = Date.parse(startIso);
  return {
    now: () => new Date(ms),
    advance(deltaMs) {
      ms += deltaMs;
    },
  };
}

async function waitFor(predicate, { turns = 500 } = {}) {
  for (let index = 0; index < turns; index += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("condition was not met");
}

function quotaCode(code) {
  return (error) => {
    assert.ok(error instanceof AskQuotaError, error?.stack);
    assert.equal(error.code, code);
    return true;
  };
}

test("AGT-105 quota defaults match the frozen contract", () => {
  assert.equal(ASK_QUOTA_DEFAULTS.maxConcurrent, 3);
  assert.equal(ASK_QUOTA_DEFAULTS.rateLimit, 10);
  assert.equal(ASK_QUOTA_DEFAULTS.rateWindowMs, 60_000);
  assert.equal(ASK_QUOTA_DEFAULTS.dailyTokenBudget, 500_000_000);
  assert.equal(ASK_QUOTA_DEFAULTS.orgDailyTokenBudget, 2_000_000_000);
});

test("AGT-105 the fourth in-flight run is refused and a terminal release reopens the slot", async () => {
  const clock = fakeClock();
  const quota = createAskQuota({ persist: false, now: clock.now });

  const grants = [];
  for (let index = 1; index <= 3; index += 1) {
    grants.push(await quota.acquire({ accountId: "acct_a" }));
  }
  await assert.rejects(quota.acquire({ accountId: "acct_a" }), (error) => {
    assert.equal(error.code, ASK_QUOTA_ERROR.CONCURRENCY_LIMIT);
    assert.ok(Number.isInteger(error.retryAfterMs) && error.retryAfterMs > 0);
    return true;
  });

  // A terminal run releases exactly one slot, and release is idempotent.
  grants[0].release();
  grants[0].release();
  const fourth = await quota.acquire({ accountId: "acct_a" });
  assert.equal((await quota.snapshot({ accountId: "acct_a" })).inFlight, 3);
  fourth.release();
  assert.equal((await quota.snapshot({ accountId: "acct_a" })).inFlight, 2);
});

test("AGT-105 the rate window is a rolling minute and slides correctly", async () => {
  const clock = fakeClock();
  const quota = createAskQuota({ persist: false, now: clock.now });

  for (let index = 0; index < 10; index += 1) {
    const grant = await quota.acquire({ accountId: "acct_rate" });
    grant.release();
  }

  await assert.rejects(quota.acquire({ accountId: "acct_rate" }), (error) => {
    assert.equal(error.code, ASK_QUOTA_ERROR.RATE_LIMITED);
    assert.ok(error.retryAfterMs > 0 && error.retryAfterMs <= 60_000);
    return true;
  });

  // 59s later the oldest admission is still inside the window.
  clock.advance(59_000);
  await assert.rejects(quota.acquire({ accountId: "acct_rate" }), quotaCode(ASK_QUOTA_ERROR.RATE_LIMITED));

  // Past the 60s boundary the window has slid and a new request is admitted.
  clock.advance(2_000);
  const afterWindow = await quota.acquire({ accountId: "acct_rate" });
  afterWindow.release();
});

test("AGT-105 the account daily budget returns a hard budget refusal", async () => {
  const clock = fakeClock();
  const quota = createAskQuota({ persist: false, now: clock.now });

  await quota.recordUsage({ accountId: "acct_budget", tokens: ASK_QUOTA_DEFAULTS.dailyTokenBudget });
  await assert.rejects(quota.acquire({ accountId: "acct_budget" }), (error) => {
    assert.equal(error.code, ASK_QUOTA_ERROR.BUDGET_EXCEEDED);
    assert.equal(error.retryable, false);
    return true;
  });

  // One token below the budget is still admitted; the check is not silently skipped.
  await quota.recordUsage({ accountId: "acct_near", tokens: ASK_QUOTA_DEFAULTS.dailyTokenBudget - 1 });
  const near = await quota.acquire({ accountId: "acct_near" });
  near.release();

  // A new UTC day starts from zero for that account.
  clock.advance(24 * 60 * 60 * 1000);
  const nextDay = await quota.acquire({ accountId: "acct_budget" });
  nextDay.release();
});

test("AGT-105 the organization fallback budget is configurable and enforced", async () => {
  const clock = fakeClock();
  const quota = createAskQuota({
    persist: false,
    now: clock.now,
    orgId: "org_alpha",
    orgDailyTokenBudget: 1_000,
  });

  await quota.recordUsage({ orgId: "org_alpha", accountId: "acct_one", tokens: 1_000 });
  await assert.rejects(
    quota.acquire({ accountId: "acct_two", orgId: "org_alpha" }),
    quotaCode(ASK_QUOTA_ERROR.BUDGET_EXCEEDED),
  );
});

test("AGT-105 a restart restores the persisted daily usage instead of resetting it", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "cloud-pi-quota-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const clock = fakeClock("2026-12-10T12:00:00.000Z");

  const first = createAskQuota({ stateDir, now: clock.now });
  await first.recordUsage({ accountId: "acct_restart", tokens: ASK_QUOTA_DEFAULTS.dailyTokenBudget });
  assert.equal((await first.snapshot({ accountId: "acct_restart" })).accountTokens, 500_000_000);

  // A fresh process reads the same file; the budget is still exhausted.
  const restarted = createAskQuota({ stateDir, now: clock.now });
  await restarted.ready;
  assert.equal((await restarted.snapshot({ accountId: "acct_restart" })).accountTokens, 500_000_000);
  await assert.rejects(
    restarted.acquire({ accountId: "acct_restart" }),
    quotaCode(ASK_QUOTA_ERROR.BUDGET_EXCEEDED),
  );

  // Persistence does not leak into the next UTC day.
  clock.advance(24 * 60 * 60 * 1000);
  const nextDay = await restarted.acquire({ accountId: "acct_restart" });
  nextDay.release();
});

test("AGT-105 maxOutputTokens outside 1..4096 is INVALID_REQUEST", async () => {
  const service = createAskService({
    store: createFakeAskStore(),
    runtime: createAutoRuntime(),
    quota: createAskQuota({ persist: false }),
  });

  for (const maxOutputTokens of [0, -1, 4_097, 1.5]) {
    await assert.rejects(service.create({ prompt: "ok", maxOutputTokens }), (error) => {
      assert.ok(error instanceof ApiError, error?.stack);
      assert.equal(error.code, "invalid_request");
      return true;
    });
  }

  const valid = await service.create({ prompt: "ok", maxOutputTokens: 4_096 });
  assert.match(valid.runId, /^r-\d{8}T\d{6}-[a-z0-9]{6}$/);
});

test("AGT-105 admission is before run creation, a detached run keeps its slot, and terminal releases it", async () => {
  const clock = fakeClock();
  const quota = createAskQuota({ persist: false, now: clock.now });
  const store = createFakeAskStore({ now: clock.now });
  const runtime = createControllableRuntime();
  const service = createAskService({
    store,
    runtime: runtime.runtime,
    quota,
    now: clock.now,
    detachGraceMs: 10 * 60_000,
  });

  const first = await service.create({ prompt: "first" });
  const events = await service.openEvents(first.runId);
  events.close();

  // The client is gone, but the run is detached (still running): the slot stays held.
  assert.equal(store.runs.get(first.runId).status, "running");
  assert.equal((await quota.snapshot({ accountId: service.accountId })).inFlight, 1);

  const second = await service.create({ prompt: "second" });
  const third = await service.create({ prompt: "third" });
  assert.equal((await quota.snapshot({ accountId: service.accountId })).inFlight, 3);

  await assert.rejects(service.create({ prompt: "fourth" }), (error) => {
    assert.ok(error instanceof ApiError, error?.stack);
    assert.equal(error.code, "rate_limited");
    assert.equal(error.status, 429);
    assert.ok(Number.isInteger(error.details.retryAfterMs) && error.details.retryAfterMs > 0);
    return true;
  });
  assert.equal(store.runs.size, 3, "a refused request must not create a run");

  // A terminal run (here: normal completion) releases its slot immediately.
  const handles = [await runtime.nextRun(), await runtime.nextRun(), await runtime.nextRun()];
  handles[0].finish({ text: "first" });
  await waitFor(async () => store.runs.get(first.runId).status === "done");
  await waitFor(async () => (await quota.snapshot({ accountId: service.accountId })).inFlight === 2);

  const fourth = await service.create({ prompt: "fourth" });
  assert.match(fourth.runId, /^r-\d{8}T\d{6}-[a-z0-9]{6}$/);
  assert.equal((await quota.snapshot({ accountId: service.accountId })).inFlight, 3);

  handles[1].finish({ text: "second" });
  handles[2].finish({ text: "third" });
});

test("provider-reported usage is counted exactly once for every returned outcome", async () => {
  for (const status of ["succeeded", "failed", "timeout", "cancelled"]) {
    const quota = createAskQuota({ persist: false });
    const service = createAskService({
      store: createFakeAskStore(),
      runtime: { async run() { return { status, text: "ok", usage: { input: 12, output: 8 } }; } },
      quota,
    });
    const run = await service.create({ prompt: "synthetic" });
    const snapshot = () => quota.snapshot({ accountId: service.accountId });
    await waitFor(async () => (await snapshot()).inFlight === 0);
    assert.equal((await snapshot()).accountTokens, 20, status);
    assert.equal((await service.get(run.runId)).usage.inputTokens, 12);
  }
});
