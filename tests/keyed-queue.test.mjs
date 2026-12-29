import assert from "node:assert/strict";
import { test } from "node:test";
import { createKeyedQueue } from "../src/keyed-queue.mjs";

test("FIFO survives a late enqueue without blocking other keys or instances", async () => {
  const queue = createKeyedQueue();
  const { promise, resolve } = Promise.withResolvers();
  const calls = [];
  const first = queue.run("a", () => calls.push(1));
  const second = queue.run("a", async () => {
    calls.push(2);
    await promise;
  });
  await first;
  const last = queue.run("a", () => calls.push(3));
  await Promise.all([queue.run("b", () => 1), createKeyedQueue().run("a", () => 2)]);
  assert.deepEqual(calls, [1, 2]);
  assert.equal(queue.size, 1);
  resolve();
  await second;
  assert.equal(await last, 3);
  assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(queue.size, 0);
});

test("failures reach their caller and do not poison the queue", async () => {
  const q = createKeyedQueue();
  const error = new Error("expected");
  const failed = q.run("x", () => { throw error; });
  const next = q.run("x", () => 42);
  await assert.rejects(failed, (reason) => reason === error);
  assert.equal(await next, 42);
  await assert.rejects(q.run("y", () => Promise.reject(error)), /expected/);
  assert.equal(q.size, 0);
  await Promise.all(Array.from({ length: 500 }, (_, i) => q.run(i, () => i)));
  assert.equal(q.size, 0);
});
