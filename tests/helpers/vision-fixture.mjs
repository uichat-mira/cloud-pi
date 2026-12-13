/**
 * Shared AGT-127 / AGT-137 fixtures for image attachments.
 *
 * The HTTP-level attachment tests and the end-to-end Ask runtime vision tests
 * need the same deterministic model registry, a valid PNG payload, the same
 * temp `ask/conversation/memory/attachment` store wiring and the same
 * run-settling poll. Keeping one copy here stops the fixtures from drifting
 * without hiding any behavior behind the helper.
 */
import { createAskStore } from "../../src/ask/store.mjs";
import { createAttachmentStore } from "../../src/conversation/attachments.mjs";
import { createConversationStore } from "../../src/conversation/store.mjs";
import { createMemoryStore } from "../../src/memory/store.mjs";
import { createModelRegistry } from "../../src/models/registry.mjs";

export const VISION_NOW_MS = Date.parse("2026-12-13T06:00:00.000Z");

export function visionNow() {
  return new Date(VISION_NOW_MS);
}

/** Complete 1x1 PNG; the exact bytes are irrelevant, only that they decode. */
export const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x01, 0x00, 0x49, 0x44,
  0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0,
  0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);
export const PNG_BASE64 = PNG_BYTES.toString("base64");

/** One vision-capable and one text-only model share the same attachment limits. */
export const VISION_MODEL_REGISTRY = {
  defaultModelId: "vision",
  models: [
    {
      id: "vision",
      name: "Vision",
      provider: "test",
      modelId: "vision-model",
      baseUrl: "https://models.example.test/v1",
      apiKey: "test-key-vision",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      supportsVision: true,
      enabled: true,
    },
    {
      id: "text-only",
      name: "Text only",
      provider: "test",
      modelId: "text-model",
      baseUrl: "https://models.example.test/v1",
      apiKey: "test-key-vision",
      contextWindow: 32_768,
      maxOutputTokens: 4_096,
      supportsVision: false,
      enabled: true,
    },
  ],
};

export function createVisionModelRegistry({ env = {}, document = VISION_MODEL_REGISTRY } = {}) {
  return createModelRegistry({ env, document });
}

/** Build the four stores a conversation/attachment harness needs. */
export function createVisionStores({ stateDir, now = visionNow, env = {} } = {}) {
  return {
    askStore: createAskStore({ stateDir, env, now }),
    conversationStore: createConversationStore({ stateDir, env, now }),
    memoryStore: createMemoryStore({ stateDir, env, now }),
    attachmentStore: createAttachmentStore({ stateDir, env, now }),
  };
}

/** Poll the Ask service until a run reaches a terminal state. */
export async function waitForAskRun(ask, runId, { accountId, timeoutMs = 3_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await ask.get(runId, { accountId });
    if (["done", "error", "cancelled"].includes(last.status)) return last;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`run ${runId} did not settle: ${JSON.stringify(last)}`);
}
