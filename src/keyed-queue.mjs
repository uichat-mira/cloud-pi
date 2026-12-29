/** One FIFO per key, scoped to the owning service. Never retain an idle key. */
export function createKeyedQueue() {
  const tails = new Map();

  function run(key, task) {
    const previous = tails.get(key) ?? Promise.resolve();
    const result = previous.then(() => task());
    // Only the last waiter can remove the key. A rejected task still releases
    // the next waiter, but its own caller receives the original rejection.
    function release() {
      if (tails.get(key) === tail) tails.delete(key);
    }
    const tail = result.then(release, release);
    tails.set(key, tail);
    return result;
  }

  return { run, get size() { return tails.size; } };
}
