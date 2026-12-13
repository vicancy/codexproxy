import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { responseTools } from "./response-tools.js";

const opaquePrefix = "codexproxy.gemini.v1.";
export const isGeminiModel = model => typeof model === "string" && model.startsWith("gemini-");
export const isGeminiReasoning = item => item?.type === "reasoning" && typeof item.encrypted_content === "string" && item.encrypted_content.startsWith(opaquePrefix);
export class GeminiRequestError extends Error { statusCode = 400; }
const reject = message => { throw new GeminiRequestError(message); };

function content(parts) {
  if (typeof parts === "string") return [{ type: "text", text: parts }];
  if (!Array.isArray(parts)) reject("Gemini message content must be text or an array");
  return parts.map(part => {
    if (["input_text", "output_text", "text"].includes(part?.type) && typeof part.text === "string") return { type: "text", text: part.text };
    if (part?.type === "input_image" && typeof part.image_url === "string" &&
        /^(?:https:\/\/|data:image\/(?:png|jpeg|webp|heic|heif);base64,)/.test(part.image_url)) {
      return { type: "image_url", image_url: { url: part.image_url } };
    }
    reject(`Unsupported Gemini content type or source: ${part?.type ?? "unknown"}`);
  });
}

export function adaptGeminiRequest(payload) {
  if (payload.previous_response_id) reject("Gemini requires full input history; previous_response_id is unsupported");
  const changes = [{ action: "translate_protocol", path: "responses_to_chat_completions" }];
  const input = typeof payload.input === "string" ? [{ role: "user", content: payload.input }] : payload.input;
  if (!Array.isArray(input)) reject("Gemini requires input messages");
  const { tools, toolMap, resolveTool } = responseTools(payload, input, changes, reject);
  const messages = [], system = [], toolImages = [];
  const assistant = () => {
    if (messages.at(-1)?.role !== "assistant") messages.push({ role: "assistant", content: "" });
    return messages.at(-1);
  };
  const flushImages = () => {
    // Chat Completions tool messages carry text only. Send images as following
    // user context, after all parallel tool results have been delivered.
    if (toolImages.length) messages.push({ role: "user", content: toolImages.splice(0) });
  };
  if (payload.instructions) system.push(...content(payload.instructions));
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) reject("Invalid Gemini input item");
    if (item.type === "additional_tools") continue;
    const toolResult = ["function_call_output", "custom_tool_call_output"].includes(item.type);
    if (!toolResult) flushImages();
    if (item.type === "reasoning") {
      if (isGeminiReasoning(item)) {
        let stored;
        try { stored = JSON.parse(Buffer.from(item.encrypted_content.slice(opaquePrefix.length), "base64").toString("utf8")); }
        catch { reject("Invalid Gemini reasoning envelope"); }
        if (stored?.model === payload.model) {
          if (typeof stored.reasoning_opaque !== "string" || typeof stored.reasoning_text !== "string") reject("Invalid Gemini reasoning envelope");
          Object.assign(assistant(), { reasoning_opaque: stored.reasoning_opaque, reasoning_text: stored.reasoning_text });
          continue;
        }
      }
      changes.push({ action: "omit_incompatible_reasoning", path: "input.reasoning" });
    } else if (["function_call", "custom_tool_call"].includes(item.type)) {
      if (typeof item.call_id !== "string" || !item.call_id || typeof item.name !== "string") reject("Invalid Gemini tool call history");
      let args;
      try {
        args = item.type === "custom_tool_call" ? { input: item.input } : JSON.parse(item.arguments);
        if (item.type === "custom_tool_call" && typeof item.input !== "string" || !args || typeof args !== "object" || Array.isArray(args)) throw new Error();
      } catch { reject("Invalid function call arguments in Gemini history"); }
      const message = assistant();
      (message.tool_calls ??= []).push({ type: "function", id: item.call_id, function: { name: resolveTool(item), arguments: JSON.stringify(args) } });
    } else if (toolResult) {
      const parts = content(item.output);
      if (typeof item.call_id === "string" && item.call_id) {
        const images = parts.filter(p => p.type === "image_url");
        messages.push({ role: "tool", tool_call_id: item.call_id, content: parts.filter(p => p.type === "text").map(p => p.text).join("\n") });
        if (images.length) toolImages.push({ type: "text", text: `Images from tool result ${item.call_id}:` }, ...images);
      } else if (item.call_id == null && typeof item.name === "string" && item.name) {
        flushImages();
        messages.push({ role: "user", content: [{ type: "text", text: `Tool context: ${item.namespace ? `${item.namespace}.` : ""}${item.name}` }, ...parts] });
        changes.push({ action: "translate_tool_context", path: "input.tool_output" });
      } else reject("Gemini tool results require call_id or a named tool context");
    } else if (item.type === "message" || !item.type && item.role) {
      const parts = content(item.content);
      if (["system", "developer"].includes(item.role)) system.push(...parts);
      else if (item.role === "user") messages.push({ role: "user", content: parts });
      else if (item.role === "assistant") {
        if (parts.some(p => p.type !== "text")) reject("Gemini assistant history must contain text");
        assistant().content += parts.map(p => p.text).join("\n");
      } else reject(`Unsupported Gemini message role: ${item.role}`);
    } else reject(`Unsupported Gemini input item: ${item.type}`);
  }
  flushImages();
  if (!messages.length) reject("Gemini requires input messages");
  if (system.some(p => p.type !== "text")) reject("Gemini system instructions must contain text");
  if (system.length) messages.unshift({ role: "system", content: system.map(p => p.text).join("\n\n") });
  const result = { model: payload.model, messages, stream: payload.stream === true };
  if (result.stream) result.stream_options = { include_usage: true };
  if (payload.max_output_tokens !== undefined) {
    if (!Number.isSafeInteger(payload.max_output_tokens) || payload.max_output_tokens <= 0) reject("Gemini max_output_tokens must be a positive integer");
    result.max_tokens = payload.max_output_tokens;
  }
  // The account catalog determines which levels a model exposes. Forward the
  // chosen level unchanged; do not silently downgrade newer model capabilities.
  if (payload.reasoning?.effort !== undefined) {
    if (!["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(payload.reasoning.effort)) reject("Invalid Gemini reasoning effort");
    result.reasoning_effort = payload.reasoning.effort;
  }
  if (tools.length) result.tools = tools.map(tool => ({ type: "function", function: tool }));
  if (payload.tool_choice !== undefined) {
    if (["auto", "none", "required"].includes(payload.tool_choice)) result.tool_choice = payload.tool_choice;
    else if (payload.tool_choice && ["function", "custom"].includes(payload.tool_choice.type)) {
      const name = resolveTool(payload.tool_choice);
      if (!toolMap.has(name)) reject("Unknown selected Gemini tool");
      result.tool_choice = { type: "function", function: { name } };
    } else reject("Unsupported Gemini tool_choice");
  }
  if (tools.length && typeof payload.parallel_tool_calls === "boolean") result.parallel_tool_calls = payload.parallel_tool_calls;
  const format = payload.text?.format;
  // Copilot can accept response_format yet return Markdown-wrapped JSON. Do
  // not promise schema enforcement that this upstream route does not provide.
  if (format && format.type !== "text") reject("Gemini structured output is unsupported by the Copilot Chat Completions route");
  for (const field of ["temperature", "top_p"]) if (payload[field] !== undefined) result[field] = payload[field];
  for (const field of ["service_tier", "store", "include", "prompt_cache_key", "text.verbosity"]) {
    if (field === "text.verbosity" ? payload.text?.verbosity !== undefined : payload[field] !== undefined) changes.push({ action: "omit_unsupported_parameter", path: field });
  }
  return { payload: result, toolMap, effort: result.reasoning_effort, changes };
}

export function geminiUsage(usage) {
  const count = v => Number.isSafeInteger(v) && v >= 0;
  if (!count(usage?.prompt_tokens) || !count(usage?.completion_tokens)) return undefined;
  const cached = usage.prompt_tokens_details?.cached_tokens, reasoning = usage.completion_tokens_details?.reasoning_tokens;
  return { input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens,
    total_tokens: count(usage.total_tokens) ? usage.total_tokens : usage.prompt_tokens + usage.completion_tokens,
    ...(count(cached) ? { input_tokens_details: { cached_tokens: cached } } : {}),
    ...(count(reasoning) ? { output_tokens_details: { reasoning_tokens: reasoning } } : {}) };
}

function responseStatus(reason) {
  if (["stop", "tool_calls"].includes(reason)) return "completed";
  if (["length", "content_filter"].includes(reason)) return "incomplete";
  throw new Error("Unsupported or missing Gemini finish reason");
}
function responseObject(state, output, status = responseStatus(state.finish_reason)) {
  const usage = geminiUsage(state.usage);
  return { id: state.responseId, object: "response", created_at: state.created, ...(state.model ? { model: state.model } : {}),
    status, output, error: null,
    incomplete_details: status === "incomplete" ? { reason: state.finish_reason === "length" ? "max_output_tokens" : "content_filter" } : null,
    ...(usage ? { usage } : {}) };
}
function reasoningItem(message, model, id = `rs_${randomUUID()}`) {
  const text = message.reasoning_text ?? "", opaque = message.reasoning_opaque ?? "";
  if (typeof text !== "string" || typeof opaque !== "string") throw new Error("Invalid Gemini reasoning");
  return { type: "reasoning", id, summary: text ? [{ type: "summary_text", text }] : [],
    ...(opaque ? { encrypted_content: opaquePrefix + Buffer.from(JSON.stringify({ model, reasoning_opaque: opaque, reasoning_text: text })).toString("base64") } : {}) };
}
function toolItem(call, toolMap, status = "completed", id) {
  const tool = toolMap.get(call.function?.name);
  if (!tool || typeof call.id !== "string" || !call.id || call.type !== "function" || typeof call.function.arguments !== "string") throw new Error("Invalid or unknown Gemini tool call");
  let args;
  try { args = JSON.parse(call.function.arguments); }
  catch { if (status === "completed") throw new Error("Gemini returned invalid tool arguments"); }
  if (status === "completed" && (!args || typeof args !== "object" || Array.isArray(args))) throw new Error("Gemini returned invalid tool arguments");
  if (tool.type === "custom" && status === "completed" && typeof args?.input !== "string") throw new Error("Gemini returned invalid custom tool input");
  return { id: id ?? `${tool.type === "custom" ? "ctc" : "fc"}_${randomUUID()}`, status, call_id: call.id, name: tool.name,
    ...(tool.namespace ? { namespace: tool.namespace } : {}),
    ...(tool.type === "custom" ? { type: "custom_tool_call", input: typeof args?.input === "string" ? args.input : "" }
      : { type: "function_call", arguments: call.function.arguments }) };
}

export function geminiResponse(value, toolMap, requestedModel) {
  const choice = value.choices?.[0], message = choice?.message;
  if (value.error || value.choices?.length !== 1 || !message || message.role !== "assistant") throw new Error("Invalid Gemini response");
  const status = responseStatus(choice.finish_reason), output = [];
  if (message.reasoning_text || message.reasoning_opaque) output.push(reasoningItem(message, requestedModel));
  if (message.content != null && typeof message.content !== "string") throw new Error("Unsupported Gemini output content");
  if (message.content) output.push({ id: `msg_${randomUUID()}`, type: "message", role: "assistant", status,
    content: [{ type: "output_text", text: message.content, annotations: [] }] });
  for (const call of message.tool_calls ?? []) output.push(toolItem(call, toolMap, status));
  return responseObject({ ...value, responseId: `resp_${value.id ?? randomUUID()}`, created: value.created ?? Math.floor(Date.now() / 1000), finish_reason: choice.finish_reason }, output, status);
}

async function* events(body) {
  const decoder = new StringDecoder("utf8"); let pending = "";
  for await (const chunk of body) {
    pending += decoder.write(Buffer.from(chunk));
    let boundary;
    while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
      if (boundary.index > 5_000_000) throw new Error("Gemini SSE frame exceeds size limit");
      const frame = pending.slice(0, boundary.index); pending = pending.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (data) yield data === "[DONE]" ? data : JSON.parse(data);
    }
    if (pending.length > 5_000_000) throw new Error("Gemini SSE frame exceeds size limit");
  }
  pending += decoder.end();
  if (pending.trim()) throw new Error("Truncated Gemini SSE frame");
}

export async function* geminiResponseStream(body, toolMap, requestedModel) {
  let sequence = 0, state, textState, reasoningState, terminal = false;
  const output = [], calls = new Map();
  const emit = (type, rest) => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...rest })}\n\n`;
  const add = item => { const index = output.length; output.push(item); return { item, index, common: { item_id: item.id, output_index: index } }; };
  for await (const event of events(body)) {
    if (event === "[DONE]") {
      if (!state?.finish_reason) throw new Error("Gemini stream ended without a finish reason");
      const status = responseStatus(state.finish_reason);
      if (reasoningState) {
        const { item, index, common } = reasoningState;
        output[index] = reasoningItem(state, requestedModel, item.id);
        if (state.reasoning_text) {
          yield emit("response.reasoning_summary_text.done", { ...common, summary_index: 0, text: state.reasoning_text });
          yield emit("response.reasoning_summary_part.done", { ...common, summary_index: 0, part: output[index].summary[0] });
        }
      }
      if (textState) {
        const { item, common } = textState; item.status = status;
        yield emit("response.output_text.done", { ...common, content_index: 0, text: item.content[0].text });
        yield emit("response.content_part.done", { ...common, content_index: 0, part: item.content[0] });
      }
      for (const call of calls.values()) {
        if (!call.slot) throw new Error("Incomplete Gemini tool call header");
        const { item, index, common } = call.slot;
        const done = toolItem(call, toolMap, status, item.id); output[index] = done;
        if (status !== "completed") continue;
        if (done.type === "custom_tool_call") yield emit("response.custom_tool_call_input.delta", { ...common, delta: done.input });
        yield emit(done.type === "custom_tool_call" ? "response.custom_tool_call_input.done" : "response.function_call_arguments.done",
          { ...common, ...(done.type === "custom_tool_call" ? { input: done.input } : { arguments: done.arguments }) });
      }
      // Do not commit tools or opaque history until the terminal marker arrives.
      // A finish_reason can precede usage or an upstream transport failure.
      for (const [index, item] of output.entries()) {
        // Codex dispatches calls on output_item.done. Leave incomplete calls
        // uncommitted even if their partial argument string happens to parse.
        if (status !== "completed" && ["function_call", "custom_tool_call"].includes(item.type)) continue;
        yield emit("response.output_item.done", { output_index: index, item });
      }
      yield emit(`response.${status}`, { response: responseObject(state, output, status) });
      terminal = true; break;
    }
    if (!event || typeof event !== "object") throw new Error("Invalid Gemini stream event");
    if (!state) {
      state = { responseId: `resp_${event.id ?? randomUUID()}`, created: event.created ?? Math.floor(Date.now() / 1000), model: event.model, reasoning_text: "", reasoning_opaque: "" };
      if (!event.error) {
        const response = responseObject(state, [], "in_progress");
        yield emit("response.created", { response }); yield emit("response.in_progress", { response });
      }
    }
    if (event.error) {
      yield emit("response.failed", { response: { ...responseObject(state, [], "failed"),
        error: { code: event.error.code ?? event.error.type ?? "upstream_error", message: event.error.message ?? "Gemini stream failed" } } });
      terminal = true; break;
    }
    if (typeof event.model === "string") state.model = event.model;
    if (event.usage) state.usage = event.usage;
    if (!Array.isArray(event.choices) || event.choices.length > 1) throw new Error("Invalid Gemini stream choices");
    const choice = event.choices[0];
    if (!choice) continue;
    if (choice.index !== 0 || state.finish_reason) throw new Error("Invalid Gemini stream choice order");
    const delta = choice.delta;
    if (!delta || typeof delta !== "object") throw new Error("Invalid Gemini stream delta");
    if (delta.reasoning_text || delta.reasoning_opaque) {
      if (!reasoningState) {
        reasoningState = add({ id: `rs_${randomUUID()}`, type: "reasoning", summary: [] });
        yield emit("response.output_item.added", { output_index: reasoningState.index, item: structuredClone(reasoningState.item) });
      }
      if (delta.reasoning_opaque !== undefined) {
        if (typeof delta.reasoning_opaque !== "string") throw new Error("Invalid Gemini reasoning state");
        state.reasoning_opaque = delta.reasoning_opaque;
      }
      if (delta.reasoning_text) {
        if (typeof delta.reasoning_text !== "string") throw new Error("Invalid Gemini reasoning delta");
        if (!state.reasoning_text) yield emit("response.reasoning_summary_part.added", { ...reasoningState.common, summary_index: 0, part: { type: "summary_text", text: "" } });
        state.reasoning_text += delta.reasoning_text;
        yield emit("response.reasoning_summary_text.delta", { ...reasoningState.common, summary_index: 0, delta: delta.reasoning_text });
      }
    }
    if (delta.content != null && typeof delta.content !== "string") throw new Error("Unsupported Gemini output content");
    if (delta.content) {
      if (!textState) {
        textState = add({ id: `msg_${randomUUID()}`, type: "message", role: "assistant", status: "in_progress", content: [] });
        yield emit("response.output_item.added", { output_index: textState.index, item: structuredClone(textState.item) });
        const part = { type: "output_text", text: "", annotations: [] };
        textState.item.content.push(part);
        yield emit("response.content_part.added", { ...textState.common, content_index: 0, part: { ...part } });
      }
      textState.item.content[0].text += delta.content;
      yield emit("response.output_text.delta", { ...textState.common, content_index: 0, delta: delta.content });
    }
    for (const fragment of delta.tool_calls ?? []) {
      if (!Number.isSafeInteger(fragment.index) || fragment.index < 0) throw new Error("Invalid Gemini tool call index");
      let call = calls.get(fragment.index);
      if (!call) { call = { function: { name: "", arguments: "" } }; calls.set(fragment.index, call); }
      if (fragment.id !== undefined) {
        if (call.id && call.id !== fragment.id) throw new Error("Gemini tool call ID changed during stream");
        call.id = fragment.id;
      }
      if (fragment.type !== undefined) call.type = fragment.type;
      const name = fragment.function?.name, args = fragment.function?.arguments;
      if (name !== undefined) {
        if (typeof name !== "string" || call.slot && name) throw new Error("Invalid Gemini tool name delta");
        call.function.name += name;
      }
      if (args !== undefined && typeof args !== "string") throw new Error("Invalid Gemini tool arguments delta");
      call.function.arguments += args ?? "";
      if (!call.slot && call.id && toolMap.has(call.function.name)) {
        const item = toolItem({ ...call, function: { ...call.function, arguments: "" } }, toolMap, "in_progress");
        call.slot = add(item);
        yield emit("response.output_item.added", { output_index: call.slot.index, item: structuredClone(item) });
        if (item.type === "function_call" && call.function.arguments) yield emit("response.function_call_arguments.delta", { ...call.slot.common, delta: call.function.arguments });
      } else if (call.slot?.item.type === "function_call" && args) yield emit("response.function_call_arguments.delta", { ...call.slot.common, delta: args });
    }
    if (choice.finish_reason != null) { responseStatus(choice.finish_reason); state.finish_reason = choice.finish_reason; }
  }
  if (!terminal) throw new Error("Gemini stream ended before [DONE]");
}

export async function adaptGeminiUpstream(upstream, adaptation) {
  if (upstream.statusCode >= 400) return upstream;
  if (upstream.headers["content-encoding"] && upstream.headers["content-encoding"] !== "identity") throw new Error("Unexpected encoded Gemini response");
  const headers = { ...upstream.headers };
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) delete headers[name];
  if (/^text\/event-stream\b/i.test(headers["content-type"] ?? "")) {
    headers["content-type"] = "text/event-stream; charset=utf-8";
    return { ...upstream, headers, body: geminiResponseStream(upstream.body, adaptation.toolMap, adaptation.payload.model) };
  }
  if (adaptation.payload.stream) throw new Error("Gemini returned a non-streaming response to a streaming request");
  const chunks = []; let size = 0;
  for await (const chunk of upstream.body) {
    size += Buffer.byteLength(chunk); if (size > 16_000_000) throw new Error("Gemini response exceeds size limit"); chunks.push(Buffer.from(chunk));
  }
  const response = geminiResponse(JSON.parse(Buffer.concat(chunks).toString("utf8")), adaptation.toolMap, adaptation.payload.model);
  headers["content-type"] = "application/json";
  return { ...upstream, headers, body: (async function* () { yield JSON.stringify(response); })() };
}
