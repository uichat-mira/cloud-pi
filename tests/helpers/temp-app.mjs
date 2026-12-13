/**
 * Ordered, single-hook cleanup for tests that own a temporary directory and one
 * or more services (HTTP servers, schedulers, gateways).
 *
 * Node runs `t.after` hooks in registration order and, once a hook throws, does
 * not run the remaining hooks. A test that deletes its temp directory before it
 * stops the listener it started therefore keeps the listener open whenever the
 * delete fails (for example `ENOTEMPTY` while the app is still writing state),
 * and `node --test` never exits.
 *
 * This module registers exactly one hook per test. Every registered stop/close
 * runs first, in registration order, and only then are the temp directories
 * removed. Both steps are idempotent: a repeated run does nothing, a stop that
 * throws cannot skip the remaining stops or the directory removal, and removing
 * an already-deleted directory is a no-op.
 */
import { rm } from "node:fs/promises";

const RM_OPTIONS = Object.freeze({ recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
const controllers = new WeakMap();

function controller(t) {
  let state = controllers.get(t);
  if (!state) {
    state = { dirs: new Set(), stops: [], done: false };
    controllers.set(t, state);
    t.after(() => run(state));
  }
  return state;
}

async function run(state) {
  if (state.done) return;
  state.done = true;
  let failure;
  for (const stop of state.stops) {
    try {
      await stop();
    } catch (error) {
      // Keep cleaning up, but still surface a genuine stop failure afterwards.
      failure ??= error;
    }
  }
  for (const dir of state.dirs) {
    try {
      await rm(dir, RM_OPTIONS);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

/** Register `dir` for removal after every registered stop has finished. */
export function useTempDir(t, dir) {
  if (dir) controller(t).dirs.add(dir);
  return dir;
}

/** Register a stop/close callback to run before the temp directories are removed. */
export function addCleanupStop(t, stop) {
  if (typeof stop === "function") controller(t).stops.push(stop);
}
