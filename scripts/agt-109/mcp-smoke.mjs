#!/usr/bin/env node
/**
 * Local process smoke for AGT-109.
 *
 * This is evidence tooling, not a production entrypoint. It starts the real
 * loopback management API, real Ask store and the real MCP adapter. Only the
 * model runtime is replaced by a deterministic failure, so `ask` demonstrates
 * the standard tool error path without a model credential. The bearer verifier
 * is a local test seam.
 *
 * Usage:
 *   node scripts/agt-109/mcp-smoke.mjs
 *   curl ... (the process prints the base URL and the smoke bearer)
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagementApi } from "../../src/api/index.mjs";
import { createAskStore } from "../../src/ask/store.mjs";

const ACCOUNT = "smoke-account";
const BEARER = "Bearer mcs_v1.local-smoke-token";

const stateDir = await mkdtemp(join(tmpdir(), "cloud-pi-agt-109-"));
const api = createManagementApi({
  scheduler: { async listSchedules() { return []; } },
  host: "127.0.0.1",
  port: 0,
  env: { CLOUD_AGENT_APP_ID: "app-local-smoke" },
  logger: { info() {}, warn() {} },
  askStore: createAskStore({ stateDir }),
  askRuntime: {
    model: { providerId: "smoke", modelId: "missing-credentials" },
    async run() {
      throw new Error("model credentials are not configured");
    },
  },
  askQuota: false,
  mcpVerifySession: async (token) => (
    token === BEARER.slice("Bearer ".length) ? { status: 200, accountId: ACCOUNT } : { status: 401 }
  ),
});

const address = await api.start();
process.stdout.write(`${JSON.stringify({ event: "mcp_smoke_ready", url: address.url, bearer: BEARER, account: ACCOUNT })}\n`);

let stopping = false;
async function stop(signal) {
  if (stopping) return;
  stopping = true;
  process.stdout.write(`${JSON.stringify({ event: "mcp_smoke_stopping", signal })}\n`);
  await api.stop().catch(() => {});
  await rm(stateDir, { recursive: true, force: true });
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { void stop(signal); });
}
