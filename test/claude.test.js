import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { adaptClaudeRequest, claudeResponse, claudeResponseStream, claudeUsage } from "../src/claude.js";
import { createProxyServer } from "../src/proxy.js";
import { loadConfig } from "../src/config.js";

const model = "claude-opus-5.5";
const tool = { type: "function", name: "lookup", parameters: { type: "object", properties: { key: { type: "string" } } } };
const request = (extra = {}) => ({ model, input: "Hello", tools: [tool], reasoning: { effort: "high" }, ...extra });
const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 8 };
async function* chunks(events, width = 7) {
  const data = Buffer.from(events.map(e => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join(""));
  for (let i = 0; i < data.length; i += width) yield data.subarray(i, i + width);
}
const start = { type: "message_start", message: { id: "msg_test", model: "claude-opus-5-5", usage } };
const finish = (stop_reason = "end_turn") => [
  { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 12 } }, { type: "message_stop" }
];
const blockEvents = (index, block, deltas = []) => [{ type: "content_block_start", index, content_block: block },
  ...deltas.map(delta => ({ type: "content_block_delta", index, delta })), { type: "content_block_stop", index }];
async function translate(events, adaptation = adaptClaudeRequest(request())) {
  const results = [];
  for await (const frame of claudeResponseStream(chunks(events), adaptation.toolMap, model)) results.push(JSON.parse(frame.split("\ndata: ")[1]));
  return results;
}

test("Claude request preserves message/tool history, images, namespaces and the selected effort", () => {
  const base = adaptClaudeRequest(request({ tools: [{ type: "namespace", name: "functions", tools: [tool] }],
    input: [{ role: "developer", content: "PRIVATE instruction" }, { role: "user", content: [{ type: "input_text", text: "hello" }, { type: "input_image", image_url: "data:image/png;base64,YWJj" }] },
      { type: "function_call", call_id: "tool_1", name: "lookup", namespace: "functions", arguments: '{"key":"x"}' },
      { type: "function_call_output", call_id: "tool_1", output: "PRIVATE result" }], reasoning: { effort: "xhigh" } }));
  assert.equal(base.payload.system[0].text, "PRIVATE instruction");
  assert.equal(base.payload.messages[0].content[1].source.data, "YWJj");
  assert.deepEqual(base.payload.messages.map(m => m.role), ["user", "assistant", "user"]);
  assert.equal(base.payload.messages[1].content[0].name, base.payload.tools[0].name);
  assert.deepEqual(base.payload.messages[1].content[0].input, { key: "x" });
  assert.equal(base.payload.messages[2].content[0].tool_use_id, "tool_1");
  assert.equal(base.payload.output_config.effort, "xhigh");
  assert.equal(base.payload.thinking.type, "adaptive");
  for (const input of [{ input: [{ type: "item_reference", id: "x" }] }, { previous_response_id: "x" },
    { tools: [{ type: "image_generation" }] }, { reasoning: { effort: "ultra" } }]) assert.throws(() => adaptClaudeRequest(request(input)), { statusCode: 400 });
  const search = adaptClaudeRequest(request({ tools: [tool, { type: "web_search" }] }));
  assert.equal(search.payload.tools.length, 1);
  assert.ok(search.changes.some(c => c.action === "omit_unsupported_tool"));
  const cache = adaptClaudeRequest(request({ prompt_cache_key: "session", instructions: "System instructions" }));
  assert.equal(cache.payload.system[0].cache_control.type, "ephemeral");
  assert.equal(cache.payload.tools[0].cache_control.type, "ephemeral");
  assert.equal(cache.payload.messages[0].content[0].text, "Hello");
});

test("Claude registers additional_tools history items as tools and resolves default-namespace calls", () => {
  const grammar = { type: "grammar", syntax: "lark", definition: "start: /[\s\S]+/" };
  const exec = description => ({ type: "custom", name: "exec", description, format: grammar });
  const embedded = (tools, id = "at_1") => ({ type: "additional_tools", id, role: "developer", tools });
  const history = [{ role: "user", content: "hi" }, { type: "custom_tool_call", call_id: "c1", name: "exec", input: "PRIVATE_INPUT" },
    { type: "custom_tool_call_output", call_id: "c1", output: "PRIVATE_OUTPUT" },
    { type: "function_call", call_id: "c2", name: "lookup", namespace: "mcp__kv", arguments: "{}" }, { type: "function_call_output", call_id: "c2", output: "ok" }];
  const gptThread = adaptClaudeRequest({ model, reasoning: { effort: "high" }, prompt_cache_key: "thread",
    input: [embedded([{ type: "namespace", name: "functions", tools: [exec("PRIVATE exec")] }, { type: "namespace", name: "mcp__kv", tools: [tool] }, { type: "web_search" }]), ...history] });
  const [execTool, lookupTool] = gptThread.payload.tools;
  assert.equal(gptThread.payload.tools.length, 2);
  assert.deepEqual(execTool.input_schema.required, ["input"]);
  assert.deepEqual(gptThread.payload.messages.map(m => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assert.equal(gptThread.payload.messages[1].content[0].name, execTool.name);
  assert.deepEqual(gptThread.payload.messages[1].content[0].input, { input: "PRIVATE_INPUT" });
  assert.equal(gptThread.payload.messages[3].content[0].name, lookupTool.name);
  assert.equal(lookupTool.cache_control.type, "ephemeral");
  assert.ok(gptThread.changes.some(c => c.action === "translate_additional_tools"));
  assert.doesNotMatch(JSON.stringify(gptThread.changes), /PRIVATE/);
  // Calls to the default namespace return without a namespace, as OpenAI emits them; other namespaces are preserved.
  const output = claudeResponse({ type: "message", id: "m", model: "claude-opus-5-5", stop_reason: "tool_use", usage, content: [
    { type: "tool_use", id: "t1", name: execTool.name, input: { input: "1+1" } }, { type: "tool_use", id: "t2", name: lookupTool.name, input: { key: "a" } }] }, gptThread.toolMap).output;
  assert.deepEqual([output[0].type, output[0].name, output[0].namespace, output[0].input], ["custom_tool_call", "exec", undefined, "1+1"]);
  assert.deepEqual([output[1].type, output[1].name, output[1].namespace], ["function_call", "lookup", "mcp__kv"]);

  // After a model switch Codex sends current top-level tools while history still carries the GPT-era item.
  const switched = adaptClaudeRequest({ model, reasoning: { effort: "high" }, tools: [exec("current"), { type: "namespace", name: "mcp__kv", tools: [tool] }],
    input: [embedded([{ type: "namespace", name: "functions", tools: [exec("stale")] }, { type: "namespace", name: "mcp__kv", tools: [tool] },
      { type: "namespace", name: "clock", tools: [{ ...tool, name: "sleep" }] }]), ...history] });
  assert.equal(switched.payload.tools.length, 3);
  assert.equal(switched.payload.tools[0].description, "current");
  assert.equal(switched.payload.messages[1].content[0].name, switched.payload.tools[0].name);
  assert.ok(switched.changes.filter(c => c.action === "omit_duplicate_tool").length === 1);
  const updated = adaptClaudeRequest({ model, input: [embedded([exec("first")]), { role: "user", content: "hi" }, embedded([exec("second")], "at_2")] });
  assert.deepEqual(updated.payload.tools.map(t => t.description), ["second"]);
  for (const input of [[{ type: "additional_tools", tools: "bad" }, { role: "user", content: "hi" }], [null, { role: "user", content: "hi" }],
    [embedded([{ type: "tool_search" }]), { role: "user", content: "hi" }]]) assert.throws(() => adaptClaudeRequest({ model, input }), { statusCode: 400 });
});

test("Claude totals add cache subsets exactly once, keep unknown reasoning and absent cache counters unknown", () => {
  assert.deepEqual(claudeUsage(usage), { input_tokens: 130, output_tokens: 8, total_tokens: 138,
    input_tokens_details: { cached_tokens: 100, cache_write_tokens: 20 }, output_tokens_details: { reasoning_tokens: null } });
  assert.equal(claudeUsage({ input_tokens: 10, output_tokens: 5 }).input_tokens, null);
});

test("named tool context without a call ID survives delegation without creating an orphan result", () => {
  const delegated = { type: "function_call_output", id: "fco_delegation", name: "create_thread", namespace: "codex_app", output: "PRIVATE delegation" };
  const input = [{ role: "user", content: "Continue" }, delegated];
  const copy = structuredClone(input);
  const adapted = adaptClaudeRequest(request({ input }));
  assert.deepEqual(adapted.payload.messages, [{ role: "user", content: [
    { type: "text", text: "Continue" }, { type: "text", text: "Tool context: codex_app.create_thread" }, { type: "text", text: "PRIVATE delegation" }
  ] }]);
  assert.deepEqual(input, copy);
  assert.doesNotMatch(JSON.stringify(adapted.changes), /PRIVATE/);
  for (const output of [{ type: "function_call_output", output: "bad" }, { ...delegated, call_id: "" }]) {
    assert.throws(() => adaptClaudeRequest(request({ input: [{ role: "user", content: "hi" }, output] })), /require call_id/);
  }
});

test("streaming preserves UTF-8, thinking signatures and stable item IDs across tool round trips", async () => {
  const adaptation = adaptClaudeRequest(request());
  const events = [start, ...blockEvents(0, { type: "thinking", thinking: "", signature: "" }, [
    { type: "thinking_delta", thinking: "先检查" }, { type: "signature_delta", signature: "PRIVATE_SIG" }]),
    ...blockEvents(1, { type: "tool_use", id: "call1", name: adaptation.payload.tools[0].name, input: {} }, [
      { type: "input_json_delta", partial_json: '{"key":' }, { type: "input_json_delta", partial_json: '"你好"}' }]), ...finish("tool_use")];
  const result = await translate(events, adaptation), final = result.at(-1).response;
  assert.equal(final.status, "completed"); assert.equal(final.model, "claude-opus-5-5");
  assert.equal(final.usage.input_tokens, 130); assert.equal(final.usage.output_tokens, 12);
  assert.equal(final.usage.output_tokens_details, undefined);
  assert.equal(final.output[0].summary[0].text, "先检查");
  assert.deepEqual(JSON.parse(final.output[1].arguments), { key: "你好" });
  const added = result.filter(e => e.type === "response.output_item.added");
  assert.deepEqual(added.map(e => e.item.id), final.output.map(o => o.id));
  assert.deepEqual(result.map(e => e.sequence_number), result.map((_, i) => i));
  const next = adaptClaudeRequest(request({ input: [{ role: "user", content: "Hello" }, ...final.output,
    { type: "function_call_output", call_id: "call1", output: "42" }] }));
  assert.equal(next.payload.messages[1].content[0].signature, "PRIVATE_SIG");
  assert.equal(next.payload.messages[1].content[0].thinking, "先检查");
  const foreign = adaptClaudeRequest(request({ input: [{ role: "user", content: "Hello" }, { type: "reasoning", encrypted_content: "GPT_OPAQUE" }] }));
  assert.ok(foreign.changes.some(c => c.action === "omit_incompatible_reasoning"));
});

test("interrupted streams never commit thinking or tools into subsequent retries", async () => {
  const thought = { type: "thinking", thinking: "PRIVATE thought", signature: "PRIVATE_SIG" };
  const redacted = { type: "redacted_thinking", data: "PRIVATE_DATA" };
  const adaptation = adaptClaudeRequest(request());
  const toolUse = { type: "tool_use", id: "call1", name: adaptation.payload.tools[0].name, input: { key: "x" } };
  const history = [{ role: "user", content: "Hello" }];
  for (const blocks of [[thought, redacted], [thought, toolUse]]) {
    const received = [];
    await assert.rejects(async () => {
      for await (const frame of claudeResponseStream(chunks([start, ...blocks.flatMap((b, i) => blockEvents(i, b))]), adaptation.toolMap, model)) received.push(JSON.parse(frame.split("\ndata: ")[1]));
    }, /before message_stop/);
    const saved = received.filter(e => e.type === "response.output_item.done").map(e => e.item);
    assert.deepEqual(saved, []);
    assert.ok(!received.some(e => e.type === "response.completed"));
    history.push(...saved);
  }
  const failed = await translate([start, ...blockEvents(0, thought), { type: "error", error: { type: "overloaded_error", message: "Busy" } }]);
  assert.deepEqual(failed.at(-1).response.output, []);
  assert.ok(!failed.some(e => e.type === "response.output_item.done"));
  const good = { type: "thinking", thinking: "Successful retry", signature: "GOOD_SIG" };
  const completed = await translate([start, ...blockEvents(0, good), ...blockEvents(1, toolUse), ...finish("tool_use")], adaptation);
  history.push(...completed.filter(e => e.type === "response.output_item.done").map(e => e.item), { type: "function_call_output", call_id: "call1", output: "42" });
  const next = adaptClaudeRequest(request({ input: history }));
  assert.deepEqual(next.payload.messages[1].content, [good, toolUse]);
  assert.equal(next.payload.messages[2].content[0].tool_use_id, "call1");
  assert.doesNotMatch(JSON.stringify(next.payload), /PRIVATE/);
});

test("Claude repairs trailing thinking in older turns while retaining text, signed reasoning and tool history", () => {
  const adaptation = adaptClaudeRequest(request());
  const thought = { type: "thinking", thinking: "PRIVATE thought", signature: "PRIVATE_SIG" };
  const redacted = { type: "redacted_thinking", data: "PRIVATE_DATA" };
  const toOutput = content => claudeResponse({ ...start.message, type: "message", stop_reason: "max_tokens", content }, adaptation.toolMap).output;
  const toolUse = { type: "tool_use", id: "call1", name: adaptation.payload.tools[0].name, input: { key: "x" } };
  const text = { type: "text", text: "Checking the result" };
  const input = [{ role: "user", content: "Hello" }, ...toOutput([thought, redacted, toolUse]),
    { type: "function_call_output", call_id: "call1", output: "42" },
    ...toOutput([thought, text, thought, redacted]), { role: "user", content: "Continue" },
    ...toOutput([thought]), { role: "user", content: "Try again" }];
  const snapshot = structuredClone(input);
  const next = adaptClaudeRequest(request({ input }));
  assert.deepEqual(next.payload.messages, [
    { role: "user", content: [{ type: "text", text: "Hello" }] },
    { role: "assistant", content: [thought, redacted, toolUse] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call1", content: [{ type: "text", text: "42" }] }] },
    { role: "assistant", content: [thought, text] },
    { role: "user", content: [{ type: "text", text: "Continue" }, { type: "text", text: "Try again" }] }
  ]);
  assert.deepEqual(input, snapshot);
});

test("custom apply_patch tools round-trip raw input and text streams do not repeat content", async () => {
  const raw = "*** Begin Patch\n你好\n*** End Patch", custom = { type: "custom", name: "apply_patch", description: "Apply the patch" };
  const adaptation = adaptClaudeRequest(request({ tools: [custom] }));
  const result = await translate([start, ...blockEvents(0, { type: "tool_use", name: adaptation.payload.tools[0].name, id: "call2", input: {} },
    [{ type: "input_json_delta", partial_json: JSON.stringify({ input: raw }) }]), ...finish("tool_use")], adaptation);
  const call = result.at(-1).response.output[0];
  assert.equal(call.type, "custom_tool_call"); assert.equal(call.input, raw);
  assert.match(call.id, /^ctc_/);
  assert.equal(result.find(e => e.type === "response.output_item.added").item.id, call.id);
  assert.equal(result.find(e => e.type === "response.custom_tool_call_input.delta").delta, raw);
  const history = adaptClaudeRequest(request({ tools: [custom], input: [{ role: "user", content: "Edit it" }, call,
    { type: "custom_tool_call_output", call_id: call.call_id, output: "Done" }] }));
  assert.equal(history.payload.messages[1].content[0].input.input, raw);
  const text = await translate([start, ...blockEvents(0, { type: "text", text: "" }, [{ type: "text_delta", text: "你好" }, { type: "text_delta", text: " world" }]), ...finish()]);
  assert.equal(text.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join(""), "你好 world");
  assert.equal(text.at(-1).response.output[0].content[0].text, "你好 world");
});

test("length limits, upstream errors and truncated streams never become successful completions", async () => {
  const limited = await translate([start, ...blockEvents(0, { type: "text", text: "partial" }), ...finish("max_tokens")]);
  assert.equal(limited.at(-1).type, "response.incomplete");
  assert.equal(limited.at(-1).response.incomplete_details.reason, "max_output_tokens");
  const error = await translate([start, { type: "error", error: { type: "overloaded_error", message: "Busy" } }]);
  assert.equal(error.at(-1).type, "response.failed");
  const unconfirmed = await translate([{ type: "error", error: { type: "overloaded_error", message: "Busy" } }]);
  assert.equal(unconfirmed.at(-1).response.model, undefined);
  await assert.rejects(translate([start]), /before message_stop/);
  const plain = claudeResponse({ ...start.message, type: "message", stop_reason: "max_tokens", content: [{ type: "text", text: "partial" }] }, new Map());
  assert.equal(plain.status, "incomplete"); assert.equal(plain.output[0].content[0].text, "partial");
});

test("HTTP proxy routes Claude to Messages, records effective effort and cache totals, redacts content", async t => {
  const records = [], captured = [];
  const proxy = createProxyServer({ config: loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct" }),
    logger: { info: r => records.push(r), error: r => records.push(r) },
    copilotClient: { async request(path, options) {
      captured.push({ path, payload: JSON.parse(options.body) });
      return { statusCode: 200, headers: { "content-type": "text/event-stream", "content-length": "999" },
        body: chunks([start, ...blockEvents(0, { type: "text", text: "PRIVATE answer" }), ...finish()]) };
    } } });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(async () => { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); });
  const base = `http://127.0.0.1:${proxy.address().port}/openai/v1/responses`;
  const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request({ input: "PRIVATE prompt", stream: true })) });
  assert.match(await res.text(), /response.completed/); assert.equal(res.headers.get("content-length"), null);
  assert.equal(captured[0].path, "/v1/messages"); assert.equal(captured[0].payload.output_config.effort, "high");
  const completed = records.findLast(r => r.event === "request.completed");
  assert.equal(completed.request.reasoning_effort, "high"); assert.equal(completed.outcome, "completed");
  assert.equal(completed.response.usage.input_tokens, 130); assert.equal(completed.response.usage.cache_write_input_tokens, 20);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
  const bad = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request({ reasoning: { effort: "ultra" } })) });
  assert.equal(bad.status, 400); await bad.text(); assert.equal(captured.length, 1);
});
