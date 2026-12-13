/**
 * AGT-133: on-demand sidecar lifecycle for the 2C2G/no-swap host.
 */
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createImBindingService } from "../src/im/bindings.mjs";
import { createOctopLifecycle } from "../src/im/octop-lifecycle.mjs";

const ACCOUNT = "acct_lifecycle";

async function makeMarkerDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "cloud-pi-octop-life-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("AGT-133 lifecycle wakes the unit before a QR task and stops it after the last binding", async (t) => {
  const dir = await makeMarkerDir(t);
  const markerPath = join(dir, "octop-sidecar.wake");
  const calls = [];
  const lifecycle = createOctopLifecycle({
    unit: "cloud-pi-octop-gateway",
    markerPath,
    runCommand: async (command, args) => {
      calls.push({ command, args });
    },
  });

  await lifecycle.ensureRunning();
  assert.match(await readFile(markerPath, "utf8"), /^\d{4}-/);
  assert.deepEqual(calls, [{ command: "sudo", args: ["-n", "systemctl", "start", "cloud-pi-octop-gateway"] }]);

  assert.deepEqual(await lifecycle.stopIfIdle({ hasBindings: true }), { stopped: false });
  await access(markerPath);

  assert.deepEqual(await lifecycle.stopIfIdle({ hasBindings: false }), { stopped: true });
  await assert.rejects(() => access(markerPath));
  assert.deepEqual(calls[1], {
    command: "sudo",
    args: ["-n", "systemctl", "stop", "cloud-pi-octop-gateway"],
  });
});

test("AGT-133 binding service wakes the sidecar for a QR session and stops it on the last unbind", async (t) => {
  const dir = await makeMarkerDir(t);
  const markerPath = join(dir, "octop-sidecar.wake");
  const calls = [];
  const lifecycle = createOctopLifecycle({
    unit: "cloud-pi-octop-gateway",
    markerPath,
    runCommand: async (command, args) => {
      calls.push({ command, args });
    },
  });
  const octop = {
    async fetchQrCode(platform) {
      return { platform, taskId: "task_life", qrcodeUrl: "https://qr.example.test/life" };
    },
    async pollQr() {
      return {
        platform: "qq",
        status: "success",
        externalUserId: "openid_life",
        credentials: { app_id: "app", app_secret: "secret", user_openid: "openid_life" },
      };
    },
    async disconnect() {
      return { disconnected: true };
    },
  };
  const bindings = createImBindingService({
    stateDir: join(dir, "state"),
    env: {},
    octopClient: octop,
    octopLifecycle: lifecycle,
  });

  const started = await bindings.startQrBind({ accountId: ACCOUNT, platform: "qq" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes("start"));

  const result = await bindings.pollQrBind({ accountId: ACCOUNT, platform: "qq", taskId: started.taskId });
  assert.equal(result.status, "success");

  await bindings.unbind({ accountId: ACCOUNT, platform: "qq" });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes("stop"));
  await assert.rejects(() => access(markerPath));
});

test("AGT-133 lifecycle rejects a unit name that could inject extra systemctl arguments", () => {
  assert.throws(
    () => createOctopLifecycle({ unit: "cloud-pi-octop-gateway;rm -rf /" }),
    /unit name/,
  );
});

test("AGT-133 an expired QR session with no binding stops the sidecar again", async (t) => {
  const dir = await makeMarkerDir(t);
  const markerPath = join(dir, "octop-sidecar.wake");
  const calls = [];
  const lifecycle = createOctopLifecycle({
    unit: "cloud-pi-octop-gateway",
    markerPath,
    runCommand: async (command, args) => {
      calls.push({ command, args });
    },
  });
  const octop = {
    async fetchQrCode(platform) {
      return { platform, taskId: "task_expired", qrcodeUrl: "https://qr.example.test/expired" };
    },
    async pollQr() {
      return { platform: "qq", status: "expired" };
    },
  };
  const bindings = createImBindingService({
    stateDir: join(dir, "state"),
    env: {},
    octopClient: octop,
    octopLifecycle: lifecycle,
  });

  const started = await bindings.startQrBind({ accountId: ACCOUNT, platform: "qq" });
  const expired = await bindings.pollQrBind({ accountId: ACCOUNT, platform: "qq", taskId: started.taskId });
  assert.equal(expired.status, "expired");
  assert.ok(calls.at(-1).args.includes("stop"));
  await assert.rejects(() => access(markerPath));
});
