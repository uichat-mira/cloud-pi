/**
 * AGT-139: the selected model's vision flag must reach the real request body.
 *
 * The previous regression is a mismatch between three capability surfaces:
 * the conversation gate (registry), the Pi provider `input` and the user
 * selection. These tests exercise the real Pi runtime against a local
 * OpenAI-compatible fixture and assert the actual `/chat/completions` body, so
 * an image can no longer be silently replaced by Pi's placeholder note.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { providerRegistration } from "../src/provider.mjs";
import { createAgentRuntime } from "../src/runtime.mjs";
import { createAgt027RuntimePort } from "../src/research/runtime/agt-027.mjs";
import { PNG_BASE64 as UNPROCESSABLE_PNG_BASE64 } from "./helpers/vision-fixture.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const API_KEY = "sk-agt139-test-0123456789";

/** Complete 1x1 PNG that Pi's Photon decoder/resizer accepts. */
const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function env(overrides = {}) {
  return {
    CLOUD_PI_MODEL_BASE_URL: "https://models.example.test/v1",
    CLOUD_PI_MODEL_API_KEY: API_KEY,
    CLOUD_PI_MODEL_ID: "vision-model",
    ...overrides,
  };
}

const PNG_IMAGE = Object.freeze({ type: "image", data: VALID_PNG_BASE64, mimeType: "image/png" });

/** Minimal OpenAI-compatible streaming endpoint that records request bodies. */
async function startFakeProvider() {
  const requests = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ headers: req.headers, body });
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      const base = {
        id: "chatcmpl-agt139",
        object: "chat.completion.chunk",
        created: 0,
        model: "vision-model",
      };
      res.write(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: { content: "图中文字是 AGT-139" }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function withRuntime(t, config) {
  const runtime = await createAgentRuntime({ config });
  t.after(() => runtime.dispose());
  return runtime;
}

test("AGT-139 a vision model registers image input and the request body carries the image part", async (t) => {
  const provider = await startFakeProvider();
  t.after(() => provider.close());
  const config = loadConfig(env({
    CLOUD_PI_MODEL_BASE_URL: provider.baseUrl,
    CLOUD_PI_MODEL_SUPPORTS_VISION: "true",
  }));

  // Source 2 of the capability: the provider declaration Pi uses to decide
  // whether an image block survives message transformation.
  assert.deepEqual(providerRegistration(config).models[0].input, ["text", "image"]);

  const runtime = await withRuntime(t, config);
  const record = await runtime.run("图里写了什么", { images: [PNG_IMAGE] });

  assert.equal(record.status, "succeeded", JSON.stringify(record.error));
  assert.match(record.text, /AGT-139/);
  assert.equal(provider.requests.length, 1, "the runtime must make exactly one model request");

  const body = provider.requests[0].body;
  const userMessage = body.messages.find((message) => message.role === "user");
  assert.ok(Array.isArray(userMessage?.content), "a vision request must use content parts, not a bare string");
  const imageParts = userMessage.content.filter((part) => part.type === "image_url");
  assert.equal(imageParts.length, 1);
  assert.equal(imageParts[0].image_url.url, `data:image/png;base64,${VALID_PNG_BASE64}`);
  assert.equal(JSON.stringify(body).includes("image omitted"), false, "Pi must not downgrade the image to a note");

  // Image bytes never leak into the classified run record.
  assert.equal(JSON.stringify(record).includes(VALID_PNG_BASE64), false);
});

test("AGT-139 a text-only runtime rejects an image before any provider request", async (t) => {
  const provider = await startFakeProvider();
  t.after(() => provider.close());
  const config = loadConfig(env({
    CLOUD_PI_MODEL_BASE_URL: provider.baseUrl,
    CLOUD_PI_MODEL_ID: "text-model",
  }));
  assert.deepEqual(providerRegistration(config).models[0].input, ["text"]);

  const runtime = await withRuntime(t, config);
  await assert.rejects(
    runtime.run("看图", { images: [PNG_IMAGE] }),
    (error) => error.code === "vision_not_supported" && /不支持图片/.test(error.message),
  );
  assert.equal(provider.requests.length, 0, "no request may be sent when the image cannot be delivered");
});

test("AGT-139 an image Pi cannot decode fails the run instead of returning a text-only answer", async (t) => {
  const provider = await startFakeProvider();
  t.after(() => provider.close());
  const config = loadConfig(env({
    CLOUD_PI_MODEL_BASE_URL: provider.baseUrl,
    CLOUD_PI_MODEL_SUPPORTS_VISION: "true",
  }));
  const runtime = await withRuntime(t, config);

  const record = await runtime.run("图里写了什么", {
    images: [{ type: "image", data: UNPROCESSABLE_PNG_BASE64, mimeType: "image/png" }],
  });

  assert.equal(record.status, "failed");
  assert.equal(record.error.code, "vision_not_supported");
  assert.match(record.error.message, /图片/);
  assert.equal(record.text, "", "a run that lost its image must not answer as if it saw it");
});

test("AGT-139 the AGT-027 fallback refuses images when the env model is text-only", async () => {
  const created = [];
  const module = {
    loadConfig,
    async createAgentRuntime(options) {
      created.push(options);
      return { async run() { return { status: "succeeded", text: "ok", usage: {}, toolCalls: [] }; }, dispose() {} };
    },
  };
  const port = createAgt027RuntimePort({
    module,
    env: env({ CLOUD_PI_MODEL_SUPPORTS_VISION: "false" }),
  });

  await assert.rejects(
    port.runAgent({ systemPrompt: "sys", prompt: "看图", images: [PNG_IMAGE] }),
    (error) => error.code === "vision_not_supported",
  );
  assert.equal(created.length, 0, "the fallback must fail instead of silently degrading to text-only");
});

test("AGT-139 user-visible source contains no raw English vision refusal", async () => {
  const roots = [join(REPO_ROOT, "src"), join(REPO_ROOT, "web", "src")];
  const forbidden = [
    "model does not support images",
    "the selected model does not support image attachments",
  ];
  const offenders = [];
  for (const root of roots) {
    for (const relative of await readdir(root, { recursive: true })) {
      const path = join(root, relative);
      let text;
      try {
        text = await readFile(path, "utf8");
      } catch {
        continue;
      }
      for (const phrase of forbidden) {
        if (text.includes(phrase)) offenders.push(`${path}: ${phrase}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
