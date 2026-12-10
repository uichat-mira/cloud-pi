/**
 * AGT-101: `runtime.run()` forwards `text_delta` increments through `onEvent`
 * while keeping the run record and the existing observation events unchanged.
 *
 * The model is Pi's own scripted `fauxProvider` driven through the real session
 * harness (`tests/helpers/session-harness.mjs`), so the `message_update` /
 * `assistantMessageEvent` chain and the runtime's `session.subscribe()` path are
 * the real ones. No network is used.
 */
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Type } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createAgentRuntime, loadConfig } from "../src/index.mjs";
import { assertNoNetworkEgress, createResearchSession } from "./helpers/session-harness.mjs";

const BASE_ENV = Object.freeze({
  CLOUD_PI_MODEL_BASE_URL: "https://faux.example.com/v1",
  CLOUD_PI_MODEL_API_KEY: "sk-test-0123456789abcdef",
  CLOUD_PI_MODEL_ID: "faux-model",
  CLOUD_PI_MODEL_PROVIDER_ID: "faux-test",
  CLOUD_PI_MODEL_CONTEXT_WINDOW: "8192",
  CLOUD_PI_MODEL_MAX_OUTPUT_TOKENS: "1024",
  CLOUD_PI_RUN_TIMEOUT_MS: "10000",
  CLOUD_PI_MAX_TOOL_CALLS: "2",
});

const cleanup = [];

after(() => {
  for (const dispose of cleanup) dispose();
  assertNoNetworkEgress();
});

function echoTool() {
  return {
    name: "echo_tool",
    label: "Echo",
    description: "Test-only tool that returns a fixed text payload.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "echo-result" }], details: {} };
    },
  };
}

/**
 * Build a real runtime whose session streams from the scripted faux model.
 *
 * `createResearchSession` supplies the `fauxProvider` + `ModelRuntime`; the
 * runtime under test assembles its own real Pi session against them. The
 * harness session itself is never prompted.
 */
async function makeRuntime({ fauxOptions } = {}) {
  const tool = echoTool();
  const handle = await createResearchSession({ tools: [tool], fauxOptions });
  const runtime = await createAgentRuntime({
    config: loadConfig(BASE_ENV),
    modelRuntime: handle.modelRuntime,
    model: handle.faux.getModel(),
    customTools: [tool],
    allowedTools: [tool.name],
  });
  cleanup.push(() => runtime.dispose());
  cleanup.push(() => handle.dispose());
  return { handle, runtime };
}

describe("AGT-101: runtime forwards incremental assistant text", () => {
  test("three text_delta events arrive in order and concatenate to the run text", async () => {
    // tokenSize {1,1} => fixed 4-character chunks; 12 chars => exactly 3 deltas.
    const { handle, runtime } = await makeRuntime({ fauxOptions: { tokenSize: { min: 1, max: 1 } } });
    handle.faux.setResponses([fauxAssistantMessage("abcdefghijkl", { stopReason: "stop" })]);

    const events = [];
    const record = await runtime.run("stream three chunks", { onEvent: (event) => events.push(event) });

    const deltas = events.filter((event) => event.type === "text_delta");
    assert.deepEqual(
      deltas.map((event) => event.delta),
      ["abcd", "efgh", "ijkl"],
    );
    assert.equal(
      deltas.map((event) => event.delta).join(""),
      record.text,
      "the deltas must reconstruct exactly what run() returns",
    );

    for (const event of deltas) {
      assert.deepEqual(Object.keys(event).sort(), ["delta", "type"]);
      assert.equal(typeof event.delta, "string");
      // No whole message object, no partial content, no tool arguments/result.
      assert.equal("message" in event, false);
      assert.equal("partial" in event, false);
      assert.equal("content" in event, false);
      assert.equal("toolCall" in event, false);
    }
  });

  test("tool_call/tool_result/run_start/run_end are unchanged and deltas still flow", async () => {
    const { handle, runtime } = await makeRuntime();
    handle.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("echo_tool", {}, { id: "call-1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("finished", { stopReason: "stop" }),
    ]);

    const events = [];
    const record = await runtime.run("use echo_tool", { onEvent: (event) => events.push(event) });
    const types = events.map((event) => event.type);

    assert.equal(types.filter((type) => type === "run_start").length, 1);
    assert.equal(types.filter((type) => type === "run_end").length, 1);
    assert.equal(types.filter((type) => type === "tool_call").length, 1);
    assert.equal(types.filter((type) => type === "tool_result").length, 1);
    assert.equal(types[0], "run_start");
    assert.equal(types[types.length - 1], "run_end");
    assert.ok(types.indexOf("tool_call") < types.indexOf("tool_result"));

    assert.equal(record.status, "succeeded");
    assert.equal(record.toolCalls.length, 1);
    assert.equal(record.toolCalls[0].name, "echo_tool");
    assert.equal(record.toolCalls[0].status, "ok");
    assert.equal(record.text, "finished");

    const deltaText = events
      .filter((event) => event.type === "text_delta")
      .map((event) => event.delta)
      .join("");
    assert.equal(deltaText, "finished");
    assert.equal(events.at(-1).status, record.status);
  });

  test("a missing onEvent does not change the run result", async () => {
    const { handle, runtime } = await makeRuntime();
    handle.faux.setResponses([fauxAssistantMessage("no observer", { stopReason: "stop" })]);

    const record = await runtime.run("no observer");
    assert.equal(record.status, "succeeded");
    assert.equal(record.text, "no observer");
  });

  test("a throwing onEvent cannot break the run", async () => {
    const { handle, runtime } = await makeRuntime();
    handle.faux.setResponses([fauxAssistantMessage("still works", { stopReason: "stop" })]);

    const record = await runtime.run("throwing observer", {
      onEvent: () => {
        throw new Error("observer exploded");
      },
    });
    assert.equal(record.status, "succeeded");
    assert.equal(record.text, "still works");
  });
});
