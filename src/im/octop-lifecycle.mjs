/**
 * On-demand lifecycle for the octop-gateway systemd sidecar (AGT-133).
 *
 * The sidecar must not stay resident on the 2C2G host when no QQ/WeChat
 * binding exists. Starting a QR session is the only moment Cloud Pi needs the
 * process before a binding exists, so this helper creates a wake marker and
 * asks systemd to start the unit. Removing the last QR binding removes the
 * marker and stops the unit. Any failure is reported to the caller; it is
 * never hidden as success.
 */
import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const UNIT_PATTERN = /^[A-Za-z0-9_.@-]{1,200}$/;

export const OCTOP_LIFECYCLE_ENV = Object.freeze({
  unit: "CLOUD_AGENT_OCTOP_UNIT",
  marker: "CLOUD_AGENT_OCTOP_WAKE_FILE",
});

function defaultRunCommand(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
        return;
      }
      resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/**
 * @param {object} [options]
 * @param {string} [options.unit] systemd unit name
 * @param {string} [options.markerPath] file matched by ConditionPathExists
 * @param {string} [options.command] privilege wrapper, default `sudo -n`
 * @param {string[]} [options.baseArgs] fixed arguments before the action
 * @param {(command:string,args:string[]) => Promise<unknown>} [options.runCommand]
 * @param {{info?:Function,warn?:Function}} [options.logger]
 */
export function createOctopLifecycle({
  unit = "cloud-pi-octop-gateway",
  markerPath = "/var/lib/cloud-pi/state/im/octop-sidecar.wake",
  command = "sudo",
  baseArgs = ["-n", "systemctl"],
  runCommand = defaultRunCommand,
  logger = {},
} = {}) {
  if (typeof unit !== "string" || !UNIT_PATTERN.test(unit)) {
    throw new TypeError("the octop sidecar unit name is invalid");
  }
  if (typeof markerPath !== "string" || !markerPath.startsWith("/")) {
    throw new TypeError("the octop sidecar wake marker must be an absolute path");
  }

  async function writeMarker() {
    await mkdir(dirname(markerPath), { recursive: true });
    await writeFile(markerPath, `${new Date().toISOString()}\n`, { mode: 0o644 });
  }

  return {
    unit,
    markerPath,
    async ensureRunning() {
      await writeMarker();
      try {
        await runCommand(command, [...baseArgs, "start", unit]);
        return { started: true };
      } catch (error) {
        logger.warn?.(`octop: systemctl start ${unit} failed (${error?.code ?? "error"})`);
        throw error;
      }
    },
    async stopIfIdle({ hasBindings } = {}) {
      if (hasBindings) return { stopped: false };
      await rm(markerPath, { force: true });
      try {
        await runCommand(command, [...baseArgs, "stop", unit]);
        return { stopped: true };
      } catch (error) {
        logger.warn?.(`octop: systemctl stop ${unit} failed (${error?.code ?? "error"})`);
        throw error;
      }
    },
  };
}
