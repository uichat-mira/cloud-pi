/**
 * One FIFO per conversation. Each channel instance owns its own queues and
 * pending count, including replies and acknowledgements still in flight.
 * The first task starts synchronously so an immediate /stop can abort it.
 */
export function createTurnQueue(onError) {
  const queues = new Map();
  const idleWaiters = new Set();
  let pending = 0;
  let activeCount = 0;

  function begin() {
    pending += 1;
  }

  function end() {
    pending -= 1;
    if (pending !== 0) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }

  function whenIdle() {
    if (!pending) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.add(resolve));
  }

  function enqueue(key, task, { onDrop, passive = false } = {}) {
    let queue = queues.get(key);
    if (!queue) {
      queue = { items: [], active: null, running: false };
      queues.set(key, queue);
    }
    queue.items.push({ task, onDrop, passive });
    begin();
    if (!queue.running) void drain(key, queue);
  }

  async function drain(key, queue) {
    queue.running = true;
    while (queue.items.length) {
      const { task, passive } = queue.items.shift();
      // Usage replies share ordering but are not model runs. Feishu also
      // releases its active run before replying, while retaining the FIFO.
      if (!passive) {
        queue.active = new AbortController();
        activeCount += 1;
      }
      const release = () => {
        if (queue.active) {
          queue.active = null;
          activeCount -= 1;
        }
      };
      try {
        await task(queue.active?.signal, release);
      } catch (error) {
        onError(error, key);
      } finally {
        release();
        end();
      }
    }
    queues.delete(key);
  }

  function interrupt(queue, notify) {
    if (!queue) return false;
    // Detach the old generation first. A turn arriving after /stop belongs
    // behind the aborting task, never in the batch we are discarding.
    const skipped = queue.items;
    queue.items = [];
    const active = queue.active;
    active?.abort();
    for (const item of skipped) {
      if (notify) item.onDrop?.();
      end();
    }
    return Boolean(active);
  }

  function stop(key, base, reply, emit) {
    const stopped = interrupt(queues.get(key), true);
    const outcome = {
      action: stopped ? "stopped" : "stop_noop",
      status: stopped ? "cancelled" : undefined,
      reason: stopped ? "stop_command" : "no_active_run",
      ...base,
    };
    begin();
    void reply(stopped)
      .then((sent) => {
        outcome.replyMessageId = sent.messageId;
        outcome.replyDelivered = sent.ok;
        emit(outcome);
      })
      .finally(end);
    return outcome;
  }

  async function stopAll(timeoutMs) {
    for (const queue of queues.values()) interrupt(queue, false);
    if (!pending) return true;
    let timer;
    try {
      return await Promise.race([
        whenIdle().then(() => true),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    begin, end, enqueue, stop, stopAll, whenIdle,
    get pendingCount() { return pending; },
    get activeRunCount() { return activeCount; },
  };
}

/** Platform copy is separate from the run status contract. */
export function chatReply(record, replies, failure = replies.failure) {
  if (record?.status === "succeeded") {
    const answer = typeof record.text === "string" ? record.text.trim() : "";
    return answer || replies.empty;
  }
  if (record?.status === "cancelled") return replies.cancelled;
  if (record?.status === "timeout") return replies.timeout;
  return failure;
}
