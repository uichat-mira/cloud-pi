import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  createOwnerGateway,
  createStreamingAgentProxy,
  loadOwnerGatewayConfig,
  verifyCloudOwner,
  verifyCloudSession,
} from "../src/api/owner-gateway.mjs";

const bearer = "Bearer mcs_v1.abcdefgh12345678";
const config = loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner-account-1" });
const response = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const ASK_RUN_ID = "r-20261210T124501-a1b2c3";
const ASK_EVENTS = `/v1/ask/${ASK_RUN_ID}/events`;

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

test("config refuses absent owner and non-loopback peers", () => {
  assert.throws(() => loadOwnerGatewayConfig({}), /OWNER_ACCOUNT_ID/);
  assert.throws(() => loadOwnerGatewayConfig({ CLOUD_AGENT_OWNER_ACCOUNT_ID: "owner", CLOUD_AGENT_API_ORIGIN: "http://example.com" }), /127.0.0.1/);
});
test("Cloud Session must be active and belong to exact owner", async () => {
  assert.equal(await verifyCloudOwner(bearer, config, async (url, init) => {
    assert.equal(url, "http://127.0.0.1:8788/v1/auth/session");
    assert.equal(init.headers.authorization, bearer);
    return response({ account: { id: "owner-account-1" } });
  }), 200);
  assert.equal(await verifyCloudOwner(bearer, config, async () => response({ account: { id: "someone-else" } })), 403);
  assert.equal(await verifyCloudOwner(bearer, config, async () => response({}, 401)), 401);
  assert.equal(await verifyCloudOwner(bearer, config, async () => { throw Error("offline"); }), 503);
});
test("session verification accepts any active account, not only the owner", async () => {
  assert.deepEqual(
    await verifyCloudSession(bearer, config, async () => response({ account: { id: "another-account" } })),
    { status: 200, accountId: "another-account" },
  );
  assert.deepEqual(
    await verifyCloudSession(bearer, config, async () => response({}, 403)),
    { status: 401 },
  );
});
test("real HTTP denies guest, enforces origin and never forwards bearer", async (t) => {
  const forwarded = [];
  const gw = createOwnerGateway({
    config, authorize: async () => 200,
    requestAgent: async ({ path, method, accountId }) => {
      forwarded.push({ url: "http://127.0.0.1:8787" + path, method, auth: undefined, accountId });
      return { status: 200, data: Buffer.from(JSON.stringify({ ok: true, data: { state: "up" } })) };
    },
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());
  assert.equal((await fetch(base + "/v1/status")).status, 401);
  assert.equal(forwarded.length, 0);
  assert.equal((await fetch(base + "/v1/status", { headers: { authorization: bearer } })).status, 200);
  assert.equal(forwarded[0].auth, undefined);
  assert.equal(forwarded[0].url, "http://127.0.0.1:8787/v1/status");
  assert.equal(forwarded[0].accountId, "owner-account-1");
  // A native write with no Origin now relies on the Bearer; a present Origin
  // still has to be the portal origin.
  assert.equal((await fetch(base + "/v1/schedules", {
    method: "POST", headers: { authorization: bearer, "content-type": "application/json" }, body: "{}",
  })).status, 200);
  assert.equal(forwarded.length, 2);
  assert.equal((await fetch(base + "/v1/schedules", {
    method: "POST",
    headers: { authorization: bearer, origin: "https://evil.example", "content-type": "application/json" },
    body: "{}",
  })).status, 403);
  assert.equal(forwarded.length, 2);
  assert.equal((await fetch(base + "/v1/schedules", {
    method: "POST", headers: { authorization: bearer, origin: config.portalOrigin, "content-type": "application/json" }, body: "{}",
  })).status, 200);
  assert.equal(forwarded.length, 3);
  assert.equal((await fetch(base + "/v1/schedules/%2e%2e", { headers: { authorization: bearer } })).status, 404);
  assert.equal(forwarded.length, 3);
});
test("non-owner cannot read private run history", async (t) => {
  let calls = 0;
  const gw = createOwnerGateway({
    config,
    authorize: async () => ({ status: 200, accountId: "another-account" }),
    requestAgent: async () => { calls++; return { status: 200, data: Buffer.from("{}") }; },
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());
  assert.equal((await fetch(base + "/v1/runs", { headers: { authorization: bearer } })).status, 403);
  assert.equal(calls, 0);
});
test("invalid and missing tokens are 401", async (t) => {
  const gw = createOwnerGateway({
    config,
    authorize: async () => ({ status: 401 }),
    requestAgent: async () => { throw new Error("must not be called"); },
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());
  assert.equal((await fetch(base + "/v1/ask", { method: "POST" })).status, 401);
  assert.equal((await fetch(base + "/v1/ask", {
    method: "POST", headers: { authorization: "Bearer mcs_v1.abcdefgh12345678", "content-type": "application/json" }, body: "{}",
  })).status, 401);
});

test("canonicalizer rejects encoded separators, external absolute URLs and invalid query shape", async (t) => {
  const paths = [];
  const gw = createOwnerGateway({ config, authorize: async () => 200,
    requestAgent: async ({ path }) => { paths.push(path); return { status: 200, data: Buffer.from("{}") }; },
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());
  const headers = { authorization: bearer };
  for (const path of ["/v1/runs?limit=9999", "/v1/runs?userId=foreign", "/v1/schedules/%252e%252e", "/v1/runs/%2Fetc", "/v1/runs?limit=10&scheduleId=%2Fetc"]) {
    assert.equal((await fetch(base + path, { headers })).status, 404, path);
  }
  assert.equal((await fetch(base + "/v1/runs?limit=10", { headers })).status, 200);
  assert.deepEqual(paths, ["/v1/runs?limit=10"]);
});
test("ask routes reject traversal and malformed run ids", async (t) => {
  const forwarded = [];
  const gw = createOwnerGateway({ config, authorize: async () => 200,
    requestAgentStream: async ({ path, res }) => {
      forwarded.push(path);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return { status: 200 };
    },
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());
  const headers = { authorization: bearer };
  for (const path of ["/v1/ask/%2e%2e", "/v1/ask/not-a-run", `/v1/ask/${ASK_RUN_ID}/../events`, `/v1/ask/${ASK_RUN_ID.toUpperCase()}`, `/v1/ask/${ASK_RUN_ID}/unknown`]) {
    assert.equal((await fetch(base + path, { headers })).status, 404, path);
  }
  assert.equal((await fetch(base + `/v1/ask/${ASK_RUN_ID}`, { headers })).status, 200);
  assert.deepEqual(forwarded, [`/v1/ask/${ASK_RUN_ID}`]);
});
test("run-now waits for terminal research without a misleading short timeout", async (suite) => {
  const calls = [];
  const gw = createOwnerGateway({config, authorize: async () => 200, requestAgent: async (request) => {
    calls.push(request);
    return {status:200, data:Buffer.from(JSON.stringify({ok:true,data:{status:"completed"}}))};
  }});
  const base = await gw.start(0);
  suite.after(() => gw.stop());
  const auth = {authorization:bearer,origin:config.portalOrigin};
  assert.equal((await fetch(base + "/v1/schedules/s-123/run-now", {method:"POST",headers:auth})).status, 200);
  assert.equal(calls[0].path, "/v1/schedules/s-123/run-now");
  assert.equal(calls[0].timeoutMs, 360000);
  assert.equal((await fetch(base + "/v1/status", {headers:{authorization:bearer}})).status, 200);
  assert.equal(calls[1].timeoutMs, 10000);
});

test("successful session checks are cached for 45s per token hash", async (t) => {
  let clock = 1_000_000;
  let authCalls = 0;
  const gw = createOwnerGateway({
    config,
    now: () => clock,
    fetchImpl: async () => { authCalls++; return response({ account: { id: "owner-account-1" } }); },
    requestAgent: async () => ({ status: 200, data: Buffer.from("{}") }),
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());
  const headers = { authorization: bearer };
  assert.equal((await fetch(base + "/v1/status", { headers })).status, 200);
  assert.equal(authCalls, 1);
  clock += 44_999;
  assert.equal((await fetch(base + "/v1/status", { headers })).status, 200);
  assert.equal(authCalls, 1);
  clock += 1;
  assert.equal((await fetch(base + "/v1/status", { headers })).status, 200);
  assert.equal(authCalls, 2);
});

test("ask is open to every account, streams frames and forwards identity", async (t) => {
  let releaseSecond;
  const second = new Promise((resolve) => { releaseSecond = resolve; });
  const seen = [];

  const upstream = await listen(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/v1/ask" && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      seen.push({ path: url.pathname, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, data: { runId: ASK_RUN_ID, status: "running" } }));
      return;
    }
    if (url.pathname === ASK_EVENTS && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" });
      res.write(`id: 1\nevent: meta\ndata: {"seq":1,"runId":"${ASK_RUN_ID}"}\n\n`);
      await second;
      res.write(`id: 2\nevent: done\ndata: {"seq":2,"finishReason":"stop"}\n\n`);
      res.end();
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  t.after(() => upstream.close());

  const gw = createOwnerGateway({
    config,
    authorize: async () => ({ status: 200, accountId: "another-account" }),
    requestAgentStream: createStreamingAgentProxy({ port: upstream.port }),
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());

  // A valid non-owner with no Origin must be able to create an ask.
  const created = await fetch(base + "/v1/ask", {
    method: "POST",
    headers: { authorization: bearer, "content-type": "application/json", "x-cloud-account-id": "spoofed" },
    body: JSON.stringify({ prompt: "hi" }),
  });
  assert.equal(created.status, 202);
  assert.equal((await created.json()).data.runId, ASK_RUN_ID);
  assert.equal(seen[0].headers["x-cloud-account-id"], "another-account");
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].body, JSON.stringify({ prompt: "hi" }));

  // Read the first frame, then let the upstream emit the terminal frame. If the
  // gateway buffered, the first frame would only arrive after the release.
  const stream = await fetch(base + ASK_EVENTS, { headers: { authorization: bearer } });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(stream.headers.get("content-length"), null);
  assert.equal(stream.headers.get("x-accel-buffering"), "no");
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  const firstFrame = await Promise.race([
    reader.read(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("first SSE frame was buffered")), 2000)),
  ]);
  assert.match(decoder.decode(firstFrame.value), /event: meta/);
  releaseSecond();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += decoder.decode(value);
  }
  assert.match(rest, /event: done/);
});
test("upstream 4xx is forwarded unchanged, never swallowed into 200", async (t) => {
  const upstream = await listen((req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: { code: "not_found" } }));
  });
  t.after(() => upstream.close());
  const gw = createOwnerGateway({
    config,
    authorize: async () => ({ status: 200, accountId: "another-account" }),
    requestAgentStream: createStreamingAgentProxy({ port: upstream.port }),
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());
  // Another account's run is a 404 from the account-scoped store, not a 403.
  const res = await fetch(base + `/v1/ask/${ASK_RUN_ID}`, { headers: { authorization: bearer } });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { ok: false, error: { code: "not_found" } });
});
test("client disconnect releases the upstream stream promptly", async (t) => {
  let upstreamResponse = null;
  let resolveClosed;
  const upstreamClosed = new Promise((resolve) => { resolveClosed = resolve; });
  const upstream = createServer((req, res) => {
    upstreamResponse = res;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("id: 1\nevent: meta\ndata: {}\n\n");
    res.on("close", () => resolveClosed(Date.now()));
  });
  await new Promise((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((done) => { upstream.closeAllConnections?.(); upstream.close(() => done()); }));
  const port = upstream.address().port;

  const gw = createOwnerGateway({
    config,
    authorize: async () => ({ status: 200, accountId: "another-account" }),
    requestAgentStream: createStreamingAgentProxy({ port }),
  });
  const base = await gw.start(0);
  t.after(() => gw.stop());
  const controller = new AbortController();
  const res = await fetch(base + ASK_EVENTS, { headers: { authorization: bearer }, signal: controller.signal });
  const reader = res.body.getReader();
  await reader.read();
  const disconnectedAt = Date.now();
  controller.abort();
  const closedAt = await Promise.race([
    upstreamClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error("upstream was not released")), 5000)),
  ]);
  assert.ok(closedAt - disconnectedAt < 5000);
  assert.ok(upstreamResponse);
});

test("owner gateway gives conversation messages the Ask byte budget only on the message route", async (t) => {
  const bodies = [];
  const gateway = createOwnerGateway({
    config,
    async requestAgent({ body }) {
      bodies.push(body.toString());
      return { status: 202, data: Buffer.from("{}"), headers: {} };
    },
  });
  const base = await gateway.start(0);
  t.after(() => gateway.stop());
  const body = JSON.stringify({ content: "界".repeat(10000) });
  const post = async (path, payload = body) => (await fetch(base + path, {
    method: "POST", headers: { authorization: "Bearer test.ticket.sig", "content-type": "application/json" }, body: payload,
  })).status;
  const path = "/v1/conversations/c-20261210T124501-a1b2c3/messages";
  assert.equal(await post(path), 202);
  assert.equal(await post(path, "x".repeat(140000)), 413);
  assert.equal(await post("/v1/conversations"), 413);
  assert.deepEqual(bodies, [body]);
});
