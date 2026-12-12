export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** 0..1 multiplier applied as `delay * multiplier`; inject 1 for determinism. */
  jitter?: number;
}

/**
 * Exponential reconnect delay. Attempt 1 returns the base delay. The optional
 * jitter multiplier is a fraction in [0, 1] so tests can pin it to 1.
 */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const baseMs = Math.max(1, options.baseMs ?? 500);
  const maxMs = Math.max(baseMs, options.maxMs ?? 10_000);
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const raw = baseMs * 2 ** (safeAttempt - 1);
  const jitter = options.jitter === undefined ? 1 : Math.min(1, Math.max(0, options.jitter));
  return Math.min(maxMs, Math.round(raw * jitter));
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
