/**
 * Cloud Pi application identity (AGT-108).
 *
 * Mira ID registers one origin with an `appId` / `appSecret` pair. Cloud Pi
 * generates that pair itself on first start and keeps it under the shared state
 * directory so an upgrade or restart reuses the same identity instead of
 * silently registering as a different application.
 *
 * The file is a local credential: it is created `0600` inside a `0700`
 * directory, never logged, never returned by the manifest, and only ever used
 * for the Mira ID registration verification endpoint.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const APP_IDENTITY_FILE = "app-identity.json";

const APP_ID_PATTERN = /^app_[a-f0-9]{32}$/;
const APP_SECRET_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export class AppIdentityError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message, { cause });
    this.name = "AppIdentityError";
    this.code = code;
  }
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest();
}

/**
 * Constant-time credential comparison. Both values are hashed first, so the
 * comparison length never depends on the caller-supplied secret and an
 * `appId` mismatch cannot be distinguished by timing or by the response body.
 */
export function verifyAppCredentials(identity, { appId, appSecret } = {}) {
  if (!identity || typeof appId !== "string" || typeof appSecret !== "string") return false;
  const idMatches = timingSafeEqual(sha256(appId), sha256(identity.appId));
  const secretMatches = timingSafeEqual(sha256(appSecret), sha256(identity.appSecret));
  return idMatches && secretMatches;
}

function parseIdentity(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new AppIdentityError("app_identity_invalid", "app-identity.json is not valid JSON");
  }
  const appId = data?.appId;
  const appSecret = data?.appSecret;
  if (typeof appId !== "string" || !APP_ID_PATTERN.test(appId)) {
    throw new AppIdentityError("app_identity_invalid", "app-identity.json contains an invalid appId");
  }
  if (typeof appSecret !== "string" || !APP_SECRET_PATTERN.test(appSecret)) {
    throw new AppIdentityError("app_identity_invalid", "app-identity.json contains an invalid appSecret");
  }
  return Object.freeze({ appId, appSecret });
}

function permissionWarning(logger, label, observed, expected) {
  const message = `${label} permissions ${observed.toString(8)} differ from the required ${expected.toString(8)}; corrected automatically`;
  logger?.warn?.(message);
}

async function tighten(path, expected, logger, label) {
  const info = await stat(path);
  const observed = info.mode & 0o777;
  if (observed === expected) return;
  permissionWarning(logger, label, observed, expected);
  try {
    await chmod(path, expected);
  } catch (error) {
    throw new AppIdentityError(
      "app_identity_permissions",
      `${label} permissions could not be corrected; fix them manually or start with a private state directory`,
      { cause: error },
    );
  }
}

function createdIdentity() {
  return Object.freeze({
    appId: `app_${randomBytes(16).toString("hex")}`,
    appSecret: randomBytes(32).toString("hex"),
  });
}

/**
 * Read or create `${stateDir}/app-identity.json`.
 *
 * A mode that differs from `0700`/`0600` is corrected with a warning instead of
 * refusing startup: the state directory is the only writer and reader, so a
 * wrong mode is an operator mistake, not a reason to take the Agent offline. If
 * the process cannot correct the mode it still fails closed.
 */
export async function loadOrCreateAppIdentity({ stateDir, logger = {} } = {}) {
  if (typeof stateDir !== "string" || stateDir.length === 0) {
    throw new AppIdentityError("app_identity_invalid", "a state directory is required for the application identity");
  }
  await mkdir(stateDir, { recursive: true, mode: DIR_MODE });
  await tighten(stateDir, DIR_MODE, logger, "application state directory");

  const file = join(stateDir, APP_IDENTITY_FILE);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw new AppIdentityError("app_identity_unreadable", "app-identity.json could not be read", { cause: error });
    }
    const identity = createdIdentity();
    try {
      await writeFile(file, `${JSON.stringify(identity)}\n`, { encoding: "utf8", mode: FILE_MODE, flag: "wx" });
    } catch (writeError) {
      if (writeError?.code !== "EEXIST") {
        throw new AppIdentityError("app_identity_unwritable", "app-identity.json could not be created", { cause: writeError });
      }
      // Another process won the first-start race; reuse its identity.
      raw = await readFile(file, "utf8");
    }
    if (raw === undefined) {
      await tighten(file, FILE_MODE, logger, "application identity file");
      return identity;
    }
  }

  const identity = parseIdentity(raw);
  await tighten(file, FILE_MODE, logger, "application identity file");
  return identity;
}
