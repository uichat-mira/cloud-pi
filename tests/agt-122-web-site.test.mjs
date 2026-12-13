/**
 * AGT-122: same-origin Web site — static serving, SPA fallback, cache policy
 * and stream transport headers.
 *
 * The real gateway HTTP server and a real loopback SSE upstream are exercised;
 * only the Web build directory is a local fixture.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  WEB_CONTENT_SECURITY_POLICY,
  createOwnerGateway,
  createStreamingAgentProxy,
  loadOwnerGatewayConfig,
} from "../src/api/owner-gateway.mjs";
import { addCleanupStop, useTempDir } from "./helpers/temp-app.mjs";

const bearer = "Bearer mcs_v1.abcdefgh12345678";
const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
const ASK_RUN_ID = "r-20261212T120000-a1b2c3";
const ASK_EVENTS = `/v1/ask/${ASK_RUN_ID}/events`;
const HTML = '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/index-abc12345.js"></script></body></html>';

async function createFixture(t) {
  const parent = await mkdtemp(join(tmpdir(), "cloud-pi-agt122-"));
  useTempDir(t, parent);
  const dist = join(parent, "dist");
  await mkdir(join(dist, "assets"), { recursive: true });
  await writeFile(join(dist, "index.html"), HTML);
  await writeFile(join(dist, "assets", "index-abc12345.js"), "console.log('app');\n");
  await writeFile(join(dist, "assets", "index-abc12345.css"), "body{color:#000}\n");
  await writeFile(join(dist, "cloud-pi-webclip.mobileconfig"), "<plist>fixture</plist>");
  await writeFile(join(parent, "outside-secret.txt"), "TOP_SECRET");
  return { dist, parent };
}

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

test("AGT-122 SPA root and deep links return no-store HTML", async (t) => {
  const { dist } = await createFixture(t);
  const gateway = createOwnerGateway({
    config,
    webRoot: dist,
    authorize: async () => 401,
    requestAgent: async () => { throw new Error("static routes must not reach the API"); },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  for (const path of ["/", "/c/c-20261212T120000-abc123"]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html/, path);
    assert.equal(res.headers.get("cache-control"), "no-store", path);
    assert.equal(res.headers.get("x-frame-options"), "DENY", path);
    assert.equal(res.headers.get("content-security-policy"), WEB_CONTENT_SECURITY_POLICY, path);
    assert.match(await res.text(), /id="root"/, path);
  }
});

test("AGT-122 content-hashed assets are immutable and typed", async (t) => {
  const { dist } = await createFixture(t);
  const gateway = createOwnerGateway({ config, webRoot: dist, authorize: async () => 401 });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const res = await fetch(base + "/assets/index-abc12345.js");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/javascript/);
  assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");

  const css = await fetch(base + "/assets/index-abc12345.css");
  assert.equal(css.status, 200);
  assert.match(css.headers.get("content-type") ?? "", /^text\/css/);
  assert.equal(css.headers.get("cache-control"), "public, max-age=31536000, immutable");
});

test("AGT-122 the iOS profile is served with the Apple configuration MIME type", async (t) => {
  const { dist } = await createFixture(t);
  const gateway = createOwnerGateway({ config, webRoot: dist, authorize: async () => 401 });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const res = await fetch(base + "/cloud-pi-webclip.mobileconfig");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/x-apple-aspen-config");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("AGT-122 missing bundles are 404, not the SPA shell", async (t) => {
  const { dist } = await createFixture(t);
  const gateway = createOwnerGateway({ config, webRoot: dist, authorize: async () => 401 });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  for (const path of ["/assets/missing-abc12345.js", "/foo.js", "/main.css"]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 404, path);
    assert.equal((await res.text()).includes('id="root"'), false, path);
  }
});

test("AGT-122 static paths cannot escape the build root", async (t) => {
  const { dist } = await createFixture(t);
  const gateway = createOwnerGateway({ config, webRoot: dist, authorize: async () => 401 });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  for (const path of [
    "/../outside-secret.txt",
    "/%2e%2e/outside-secret.txt",
    "/assets/%2e%2e/outside-secret.txt",
    "/..%2foutside-secret.txt",
    "/assets/..%5coutside-secret.txt",
  ]) {
    const res = await fetch(base + path);
    const body = await res.text();
    assert.equal(res.status, 404, path);
    assert.equal(body.includes("TOP_SECRET"), false, path);
  }
});

test("AGT-122 the static build does not shadow API, OAuth or public application routes", async (t) => {
  const { dist } = await createFixture(t);
  const forwarded = [];
  const gateway = createOwnerGateway({
    config,
    webRoot: dist,
    authorize: async () => 401,
    requestAgent: async ({ path, method }) => {
      forwarded.push({ path, method });
      return { status: 200, data: Buffer.from(JSON.stringify({ ok: true })) };
    },
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  assert.equal((await fetch(base + "/.well-known/mira-application")).status, 200);
  assert.equal((await fetch(base + "/oauth/start", { redirect: "manual" })).status, 200);
  assert.equal((await fetch(base + "/v1/status")).status, 401);

  const verify = await fetch(base + "/mira/verify-registration", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ appId: "x", appSecret: "y" }),
  });
  assert.equal(verify.status, 200);

  assert.deepEqual(forwarded.map((entry) => entry.path), [
    "/.well-known/mira-application",
    "/oauth/start",
    "/mira/verify-registration",
  ]);
});

test("AGT-122 SSE through the gateway keeps no-store, no-buffering headers and streams", async (t) => {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const upstream = await listen(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write(`id: 1\nevent: meta\ndata: {"seq":1,"runId":"${ASK_RUN_ID}"}\n\n`);
    await released;
    res.write('id: 2\nevent: done\ndata: {"seq":2,"finishReason":"stop"}\n\n');
    res.end();
  });
  addCleanupStop(t, () => upstream.close());

  const { dist } = await createFixture(t);
  const gateway = createOwnerGateway({
    config,
    webRoot: dist,
    authorize: async () => ({ status: 200, accountId: "another-account" }),
    requestAgentStream: createStreamingAgentProxy({ port: upstream.port }),
  });
  const base = await gateway.start(0);
  addCleanupStop(t, () => gateway.stop());

  const res = await fetch(base + ASK_EVENTS, { headers: { authorization: bearer } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-accel-buffering"), "no");
  assert.equal(res.headers.get("content-encoding"), null);
  assert.equal(res.headers.get("content-length"), null);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const first = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("first SSE frame was buffered")), 2000)),
  ]);
  assert.match(decoder.decode(first.value), /event: meta/);
  release();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += decoder.decode(value);
  }
  assert.match(rest, /event: done/);
});

test("AGT-122 a missing Web build fails loudly instead of serving a stale page", async () => {
  assert.throws(
    () => createOwnerGateway({ config, webRoot: "/nonexistent/cloud-pi-web-dist" }),
    /index\.html/,
  );
});
