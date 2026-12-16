import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { adaptGeminiRequest, geminiResponse, geminiResponseStream, geminiUsage } from "../src/gemini.js";
import { adaptClaudeRequest } from "../src/claude.js";
import { adaptCopilotResponses } from "../src/copilot.js";
import { loadConfig } from "../src/config.js";
import { createProxyServer } from "../src/proxy.js";

const model = "gemini-test";
const tool = { type: "function", name: "lookup", parameters: { type: "object", properties: { key: { type: "string" } } } };
const custom = { type: "custom", name: "exec", format: { type: "text" } };
const image = { type: "input_image", image_url: "data:image/png;base64,YWJj" };
const request = (extra = {}) => ({ model, input: "Hello", tools: [tool, custom], reasoning: { effort: "high" }, ...extra });
const usage = { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 10 } };
const chunk = (delta, finish_reason = null) => ({ id: "chat_1", model, created: 123, choices: [{ index: 0, delta, finish_reason }] });
const completion = (message, finish_reason = "stop") => ({ id: "chat_1", model, created: 123, choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason }], usage });
async function* chunks(events, width = 7) {
  const data = Buffer.from(events.map(e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\r\n\r\n`).join(""));
  for (let i = 0; i < data.length; i += width) yield data.subarray(i, i + width);
}
const decode = frame => JSON.parse(frame.split("\ndata: ")[1]);
async function translate(events, adaptation = adaptGeminiRequest(request())) {
  const result = [];
  for await (const frame of geminiResponseStream(chunks(events), adaptation.toolMap, model)) result.push(decode(frame));
  return result;
}
const finish = (reason = "stop") => [chunk({}, reason), { choices: [], usage }, "[DONE]"];

test("Gemini translates instructions, tool history and images without losing parallel results", () => {
  const adapted = adaptGeminiRequest(request({ instructions: "Be helpful", input: [
    { role: "developer", content: "Keep context" }, { role: "user", content: [image, { type: "input_text", text: "Inspect" }] },
    { type: "function_call", name: "lookup", namespace: "functions", call_id: "c1", arguments: '{"key":"a"}' },
    { type: "custom_tool_call", name: "exec", call_id: "c2", input: "1+1" },
    { type: "function_call_output", call_id: "c1", output: [image, { type: "input_text", text: "found" }] },
    { type: "custom_tool_call_output", call_id: "c2", output: "2" },
    { type: "function_call_output", name: "context", namespace: "agents", output: "Additional context" }
  ], stream: true, max_output_tokens: 2048, parallel_tool_calls: false, tool_choice: { type: "custom", name: "exec" } }));
  const p = adapted.payload;
  assert.deepEqual(p.messages.map(m => m.role), ["system", "user", "assistant", "tool", "tool", "user", "user"]);
  assert.equal(p.messages[0].content, "Be helpful\n\nKeep context");
  assert.equal(p.messages[1].content[0].image_url.url, image.image_url);
  assert.equal(p.messages[2].tool_calls.length, 2);
  assert.equal(p.messages[2].tool_calls[0].function.name, p.tools[0].function.name);
  assert.equal(p.messages[2].tool_calls[1].function.arguments, '{"input":"1+1"}');
  assert.equal(p.messages[3].content, "found");
  assert.equal(p.messages[4].tool_call_id, "c2");
  assert.equal(p.messages[5].content[1].image_url.url, image.image_url);
  assert.equal(p.messages[6].content[0].text, "Tool context: agents.context");
  assert.equal(p.tool_choice.function.name, p.tools[1].function.name);
  assert.equal(p.parallel_tool_calls, false);
  assert.equal(p.reasoning_effort, "high");
  assert.equal(p.max_tokens, 2048);
  assert.deepEqual(p.stream_options, { include_usage: true });
  assert.equal(adaptGeminiRequest({ model, input: "hello" }).payload.reasoning_effort, undefined);
});

test("Gemini tool catalogs support additional_tools, namespaces and custom input round trips", () => {
  const tools = [{ type: "namespace", name: "functions", tools: [custom] }, { type: "namespace", name: "mcp__store", tools: [tool] }];
  const input = [{ type: "additional_tools", tools }, { role: "user", content: "Call tools" }];
  const a = adaptGeminiRequest({ model, tools: [{ ...custom, description: "Current definition" }], input });
  assert.equal(a.payload.tools.length, 2);
  assert.equal(a.payload.tools[0].function.description, "Current definition");
  const calls = a.payload.tools.map((t, i) => ({ id: `c${i}`, type: "function", function: { name: t.function.name,
    arguments: i === 0 ? '{"input":"console.log(1)"}' : '{"key":"x"}' } }));
  const response = geminiResponse(completion({ content: null, reasoning_opaque: "PRIVATE_SIGNATURE", reasoning_text: "Plan", tool_calls: calls }, "tool_calls"), a.toolMap, model);
  const [reasoning, exec, lookup] = response.output;
  assert.equal(exec.type, "custom_tool_call"); assert.match(exec.id, /^ctc_/);
  assert.equal(exec.namespace, undefined); assert.equal(exec.input, "console.log(1)");
  assert.equal(lookup.namespace, "mcp__store"); assert.equal(lookup.name, "lookup");
  const round = adaptGeminiRequest({ model, tools, input: [...input, ...response.output,
    ...calls.map(c => ({ type: "function_call_output", call_id: c.id, output: "ok" }))] });
  const assistant = round.payload.messages.find(m => m.role === "assistant");
  assert.equal(assistant.reasoning_opaque, "PRIVATE_SIGNATURE");
  assert.equal(assistant.reasoning_text, "Plan");
  assert.deepEqual(assistant.tool_calls, calls);
  const switched = adaptCopilotResponses({ model: "gpt-test", input: [reasoning, exec, lookup] });
  assert.deepEqual(switched.payload.input, [exec, lookup]);
  const otherGemini = adaptGeminiRequest({ model: "gemini-other", tools, input: [...input, ...response.output] });
  assert.equal(otherGemini.payload.messages.find(m => m.role === "assistant").reasoning_opaque, undefined);
  const claude = adaptClaudeRequest({ model: "claude-test", tools, input: [...input, ...response.output] });
  assert.ok(claude.changes.some(c => c.action === "omit_incompatible_reasoning"));
  assert.doesNotMatch(JSON.stringify(round.changes), /PRIVATE/);
});

test("Gemini rejects unsupported formats and input it cannot represent", () => {
  const format = { type: "json_schema", name: "answer", schema: { type: "object", properties: { answer: { type: "string" } } }, strict: true };
  const a = adaptGeminiRequest(request({ text: { format: { type: "text" }, verbosity: "high" }, store: false, service_tier: "priority", prompt_cache_key: "private-session", temperature: 0.7 }));
  assert.equal(a.payload.temperature, 0.7);
  assert.equal(a.payload.service_tier, undefined);
  for (const extra of [{ text: { format } }, { text: { format: { type: "json_object" } } }, { previous_response_id: "resp_old" }, { input: [null] }, { input: [{ type: "item_reference", id: "i" }] },
    { input: [{ role: "user", content: [{ type: "input_file", file_id: "file_1" }] }] },
    { tools: [{ type: "image_generation" }] }, { input: [{ type: "additional_tools", tools: "bad" }] },
    { tool_choice: { type: "function", name: "missing" } }, { max_output_tokens: -1 }, { reasoning: { effort: "invalid" } },
    { input: [{ type: "reasoning", encrypted_content: "codexproxy.gemini.v1.invalid" }] }]) {
    assert.throws(() => adaptGeminiRequest(request(extra)), { statusCode: 400 });
  }
  assert.equal(adaptGeminiRequest(request({ tools: [tool, { type: "web_search" }] })).payload.tools.length, 1);
});

test("Gemini streaming emits live text, stable IDs, reasoning and final usage after DONE", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const source = (async function* () {
    yield* chunks([chunk({ role: "assistant", reasoning_text: "Thinking " }), chunk({ reasoning_text: "完成", content: "Hello " })]);
    await gate;
    yield* chunks([chunk({ content: "世界", reasoning_opaque: "PRIVATE_SIGNATURE" }), ...finish()]);
  })();
  const stream = geminiResponseStream(source, new Map(), model), emitted = [];
  while (true) {
    const { value } = await stream.next();
    const e = decode(value); emitted.push(e);
    if (e.type === "response.output_text.delta") break;
  }
  assert.equal(emitted.at(-1).delta, "Hello ");
  assert.ok(!emitted.some(e => e.type === "response.completed"));
  release();
  for await (const value of stream) emitted.push(decode(value));
  assert.deepEqual(emitted.map(e => e.sequence_number), emitted.map((_, i) => i));
  const response = emitted.at(-1).response;
  assert.equal(response.status, "completed"); assert.equal(response.model, model); assert.equal(response.created_at, 123);
  assert.deepEqual(response.usage, { input_tokens: 100, output_tokens: 25, total_tokens: 125,
    input_tokens_details: { cached_tokens: 40 }, output_tokens_details: { reasoning_tokens: 10 } });
  assert.equal(response.output[0].summary[0].text, "Thinking 完成");
  assert.equal(response.output[1].content[0].text, "Hello 世界");
  const textId = response.output[1].id;
  assert.ok(emitted.filter(e => e.type === "response.output_text.delta").every(e => e.item_id === textId));
  const replay = adaptGeminiRequest({ model, input: [{ role: "user", content: "hi" }, ...response.output, { role: "user", content: "continue" }] });
  assert.equal(replay.payload.messages[1].reasoning_opaque, "PRIVATE_SIGNATURE");
  assert.equal(replay.payload.messages[1].content, "Hello 世界");
});

test("Gemini interleaved streaming function and custom calls preserve names, arguments and opaque state", async () => {
  const a = adaptGeminiRequest(request());
  const [lookup, exec] = a.payload.tools.map(t => t.function.name);
  const events = await translate([
    chunk({ tool_calls: [{ index: 0, type: "function", id: "c1", function: { name: lookup.slice(0, 10), arguments: '{"key":' } }] }),
    chunk({ reasoning_opaque: "opaque-before", tool_calls: [
      { index: 0, function: { name: lookup.slice(10), arguments: '"x"}' } },
      { index: 1, type: "function", id: "c2", function: { name: exec, arguments: '{"input":"print(' } }
    ] }),
    chunk({ reasoning_opaque: "opaque-final", tool_calls: [{ index: 1, function: { arguments: '1)"}' } }] }),
    ...finish("tool_calls")
  ], a);
  const response = events.at(-1).response;
  const calls = response.output.filter(i => i.type !== "reasoning");
  assert.deepEqual(calls.map(c => c.call_id), ["c1", "c2"]);
  assert.equal(calls[0].arguments, '{"key":"x"}'); assert.equal(calls[1].input, "print(1)");
  assert.equal(events.filter(e => e.type === "response.function_call_arguments.delta").map(e => e.delta).join(""), calls[0].arguments);
  assert.equal(events.filter(e => e.type === "response.custom_tool_call_input.delta").map(e => e.delta).join(""), calls[1].input);
  const replay = adaptGeminiRequest(request({ input: [{ role: "user", content: "hi" }, ...response.output,
    { type: "function_call_output", call_id: "c1", output: "ok" }, { type: "custom_tool_call_output", call_id: "c2", output: "ok" }] }));
  assert.equal(replay.payload.messages[1].reasoning_opaque, "opaque-final");
  assert.equal(replay.payload.messages[1].tool_calls.length, 2);
});

test("Gemini truncated and malformed streams cannot commit history or complete successfully", async () => {
  const a = adaptGeminiRequest(request());
  const call = { index: 0, type: "function", id: "c", function: { name: a.payload.tools[0].function.name, arguments: "{}" } };
  for (const tail of [[], [chunk({}, "tool_calls")], [{ choices: [], usage }]]) {
    const received = [];
    await assert.rejects(async () => {
      for await (const frame of geminiResponseStream(chunks([chunk({ reasoning_opaque: "PRIVATE", tool_calls: [call] }), ...tail]), a.toolMap, model)) received.push(decode(frame));
    }, /before \[DONE\]/);
    assert.ok(!received.some(e => ["response.output_item.done", "response.completed"].includes(e.type)));
    assert.ok(!received.some(e => e.item?.encrypted_content));
  }
  await assert.rejects(translate(["[DONE]"]), /without a finish reason/);
  await assert.rejects(translate([chunk({}, "unknown")]), /finish reason/);
  await assert.rejects(translate([chunk({}, "stop"), chunk({ content: "late" }), "[DONE]"]), /choice order/);
  await assert.rejects(translate([chunk({ tool_calls: [{ ...call, function: { name: "missing", arguments: "{}" } }] }), ...finish("tool_calls")]), /Incomplete Gemini tool call header/);
  await assert.rejects(translate([chunk({ tool_calls: [{ ...call, function: { ...call.function, arguments: "{" } }] }), ...finish("tool_calls")]), /invalid tool arguments/);
  const failed = await translate([chunk({ content: "partial" }), { error: { code: "overloaded", message: "Try later" } }]);
  assert.equal(failed.at(-1).type, "response.failed"); assert.equal(failed.at(-1).response.error.code, "overloaded");
  assert.ok(!failed.some(e => e.type === "response.output_item.done"));
});

test("Gemini token limits and content filters stay incomplete, missing usage stays unknown", async () => {
  for (const [reason, expected] of [["length", "max_output_tokens"], ["content_filter", "content_filter"]]) {
    const output = await translate([chunk({ content: "partial" }), chunk({}, reason), "[DONE]"]);
    assert.equal(output.at(-1).type, "response.incomplete");
    assert.equal(output.at(-1).response.incomplete_details.reason, expected);
    assert.equal(output.at(-1).response.usage, undefined);
  }
  const response = geminiResponse(completion({ content: "partial" }, "length"), new Map(), model);
  assert.equal(response.status, "incomplete"); assert.equal(response.output[0].status, "incomplete");
  assert.equal(geminiUsage({ prompt_tokens: 5 }), undefined);
  assert.deepEqual(geminiUsage({ prompt_tokens: 10, completion_tokens: 5 }), { input_tokens: 10, output_tokens: 5, total_tokens: 15 });
  const a = adaptGeminiRequest(request());
  const truncated = await translate([chunk({ tool_calls: a.payload.tools.map((t, i) => ({ index: i, type: "function", id: `c${i}`,
    function: { name: t.function.name, arguments: i ? '{"input":"partial' : '{"key":' } })) }), ...finish("length")], a);
  assert.equal(truncated.at(-1).type, "response.incomplete");
  assert.ok(truncated.at(-1).response.output.every(item => item.status === "incomplete"));
  assert.ok(!truncated.some(e => ["response.output_item.done", "response.function_call_arguments.done", "response.custom_tool_call_input.done"].includes(e.type)));
});

test("HTTP proxy routes Gemini, keeps old images by default, records usage, and preserves upstream errors", async t => {
  const records = [], captured = [];
  let status = 200, streaming = true;
  const proxy = createProxyServer({ config: loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct" }),
    logger: { info: r => records.push(r), error: r => records.push(r) },
    copilotClient: { async request(path, options) {
      captured.push({ path, payload: JSON.parse(options.body), vision: options.hasImages });
      const errorBody = JSON.stringify({ error: { code: "rate_limit", message: "Retry later" } });
      return { statusCode: status, headers: { "content-type": streaming && status === 200 ? "text/event-stream" : "application/json", "content-length": status === 200 ? "999" : String(Buffer.byteLength(errorBody)) },
        body: status !== 200 ? (async function* () { yield errorBody; })()
          : streaming ? chunks([chunk({ content: "PRIVATE answer" }), ...finish()])
          : (async function* () { yield JSON.stringify(completion({ content: "PRIVATE answer" })); })() };
    } } });
  proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
  t.after(async () => { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)); });
  const url = `http://127.0.0.1:${proxy.address().port}/openai/v1/responses`;
  const send = payload => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const input = [{ role: "user", content: [image] }, { role: "assistant", content: "Old response" },
    { role: "user", content: "PRIVATE prompt" }, { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: [image] }];
  for (const stream of [true, false]) {
    streaming = stream;
    const res = await send(request({ input, stream }));
    assert.equal(res.status, 200); assert.equal(res.headers.get("content-length"), null);
    const data = await res.text();
    if (stream) assert.match(data, /response.completed/); else assert.equal(JSON.parse(data).status, "completed");
    const sent = captured.at(-1);
    assert.equal(sent.path, "/chat/completions"); assert.equal(sent.vision, true);
    assert.equal(sent.payload.messages[0].content[0].image_url.url, image.image_url);
    const completed = records.findLast(r => r.event === "request.completed");
    assert.equal(completed.outcome, "completed"); assert.equal(completed.request.reasoning_effort, "high");
    assert.equal(completed.response.usage.input_tokens, 100); assert.equal(completed.response.usage.reasoning_output_tokens, 10);
  }
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
  const bad = await send(request({ previous_response_id: "old" }));
  assert.equal(bad.status, 400); await bad.text(); assert.equal(captured.length, 2);
  status = 429;
  const errorRes = await send(request());
  assert.equal(errorRes.status, 429);
  assert.equal((await errorRes.json()).error.code, "rate_limit");
  assert.equal(captured.length, 3);
});
