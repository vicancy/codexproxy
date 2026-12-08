import test from "node:test";
import assert from "node:assert/strict";
import { applyImageBudget, OMITTED_IMAGE_TEXT } from "../src/image-budget.js";

function image(id) {
  return { type: "input_image", image_url: `data:image/png;base64,${id}`, detail: "original" };
}

for (const count of [0, 39, 40, 41, 50, 51, 120]) {
  test(`retains latest 40 of ${count} images, preserving all text and call/result metadata`, () => {
    const request = {
      model: "test",
      input: Array.from({ length: count }, (_, i) => ({
        type: i % 2 ? "function_call_output" : "custom_tool_call_output",
        id: `result-${i}`, call_id: `call-${i}`,
        output: [{ type: "input_text", text: `screen ${i}` }, image(i)],
        encrypted_content: `opaque-${i}`,
        internal_chat_message_metadata_passthrough: { sequence: i }
      }))
    };
    const original = structuredClone(request);
    const removed = Math.max(0, count - 40);
    assert.deepEqual(applyImageBudget(request), { before: count, removed, after: Math.min(count, 40) });
    for (let i = 0; i < count; i++) {
      if (i < removed) original.input[i].output[1] = { type: "input_text", text: OMITTED_IMAGE_TEXT };
    }
    assert.deepEqual(request, original);
    assert.equal(applyImageBudget(request).removed, 0, "trimming is idempotent");
  });
}

test("one global budget covers messages and mixed tool results in chronological order", () => {
  const request = {
    tools: [{ example: image("schema") }],
    input: [
      { role: "user", content: [image(0), { type: "input_text", text: "reference" }, image(1)] },
      { type: "function_call", call_id: "a", name: "screen", arguments: "{}" },
      { type: "function_call_output", call_id: "a", output: [image(2), image(3)] },
      { type: "custom_tool_call_output", call_id: "b", output: [image(4)], metadata: { picture: image("metadata") } },
      { type: "reasoning", encrypted_content: "opaque", summary: [] },
      { type: "function_call_output", call_id: "c", output: JSON.stringify(image("string")) },
      { role: "user", content: [image(5)] }
    ]
  };
  const original = structuredClone(request);
  assert.deepEqual(applyImageBudget(request, 3), { before: 6, removed: 3, after: 3 });
  for (const [item, key, index] of [[0, "content", 0], [0, "content", 2], [2, "output", 0]]) {
    original.input[item][key][index] = { type: "input_text", text: OMITTED_IMAGE_TEXT };
  }
  assert.deepEqual(request, original);
});

test("disabled budget and non-list inputs are untouched", () => {
  for (const request of [null, {}, { input: "hello" }, { input: [{ content: [image(0), image(1)] }] }]) {
    const before = structuredClone(request);
    assert.equal(applyImageBudget(request, 0).removed, 0);
    assert.deepEqual(request, before);
  }
});
