/**
 * Small fixed-window rate limiter shared by the public application surface.
 *
 * The limiter is deliberately in-memory: it guards one process, not a cluster,
 * and the public surface has no other durable admission state. A bucket is
 * keyed by caller-controlled text (IP, or a fixed global key), so the table is
 * swept periodically to keep an abusive caller from growing it without bound.
 */

const DEFAULT_MAX_KEYS = 4_096;

function positiveInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${field} must be a positive integer`);
  }
  return value;
}

/**
 * @param {{ limit: number, windowMs: number, now?: () => number, maxKeys?: number }} options
 */
export function createWindowRateLimiter({ limit, windowMs, now = () => Date.now(), maxKeys = DEFAULT_MAX_KEYS } = {}) {
  positiveInteger(limit, "limit");
  positiveInteger(windowMs, "windowMs");
  positiveInteger(maxKeys, "maxKeys");
  const clock = typeof now === "function" ? now : () => Number(now);
  const buckets = new Map();

  function bucketFor(key) {
    const timestamp = clock();
    let bucket = buckets.get(key);
    if (!bucket || timestamp >= bucket.resetAt) {
      bucket = { count: 0, resetAt: timestamp + windowMs };
      buckets.set(key, bucket);
      if (buckets.size > maxKeys) sweep(timestamp);
    }
    return bucket;
  }

  function sweep(timestamp) {
    for (const [key, bucket] of buckets) {
      if (timestamp >= bucket.resetAt) buckets.delete(key);
    }
    // If every entry is still live, drop the oldest insertion order entries.
    while (buckets.size > maxKeys) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
  }

  /** True when the key has already exhausted its current window. */
  function isBlocked(key) {
    const bucket = buckets.get(key);
    return Boolean(bucket && clock() < bucket.resetAt && bucket.count >= limit);
  }

  /** Count one attempt against the key. */
  function hit(key) {
    bucketFor(key).count += 1;
  }

  /**
   * Count one attempt and report whether it is allowed. The attempt that
   * reaches the limit is still allowed; the next one is rejected.
   */
  function allow(key) {
    if (isBlocked(key)) return false;
    hit(key);
    return true;
  }

  function retryAfterMs(key) {
    const bucket = buckets.get(key);
    if (!bucket) return 0;
    return Math.max(0, bucket.resetAt - clock());
  }

  return { allow, hit, isBlocked, retryAfterMs };
}
