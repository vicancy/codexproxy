import { createHash, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

const opaquePrefix = "codexproxy.claude.v1.";
export const isClaudeReasoning = item => item?.type === "reasoning" && typeof item.encrypted_content === "string" && item.encrypted_content.startsWith(opaquePrefix);
const levels = ["low", "medium", "high", "xhigh", "max"];
export const isClaudeModel = model => typeof model === "string" && model.startsWith("claude-");
export class ClaudeRequestError extends Error { statusCode = 400; }
const reject = message => { throw new ClaudeRequestError(message); };
const toolName = (name, namespace) => `tool_${createHash("sha256").update(JSON.stringify([namespace ?? null, name])).digest("hex").slice(0, 32)}`;
const packet = (model, block) => opaquePrefix + Buffer.from(JSON.stringify({ model, block })).toString("base64");

function content(parts) {
  if (typeof parts === "string") return [{ type: "text", text: parts }];
  if (!Array.isArray(parts)) return reject("Claude message content must be text or an array");
  return parts.map(part => {
    if (["input_text", "output_text", "text"].includes(part.type) && typeof part.text === "string") return { type: "text", text: part.text };
    if (part.type === "input_image") {
      const url = part.image_url;
      if (typeof url !== "string") return reject("Claude images require an image_url");
      const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(url);
      if (match) return { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
      if (/^https:\/\//.test(url)) return { type: "image", source: { type: "url", url } };
      return reject("Unsupported Claude image source");
    }
    if (part.type === "input_file" && typeof part.file_data === "string") {
      const match = /^data:application\/pdf;base64,([A-Za-z0-9+/=\r\n]+)$/.exec(part.file_data);
      if (match) return { type: "document", source: { type: "base64", media_type: "application/pdf", data: match[1] } };
    }
    return reject(`Unsupported Claude content type: ${part.type ?? "unknown"}`);
  });
}

export function adaptClaudeRequest(payload) {
  if (payload.previous_response_id) reject("Claude requires full input history; previous_response_id is unsupported");
  const tools = [], toolMap = new Map(), changes = [{ action: "translate_protocol", path: "responses_to_messages" }];
  const visitTool = (tool, namespace, source = "tools") => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) reject("Invalid Claude tool definition");
    // Codex may advertise its OpenAI-hosted search even for a custom catalog.
    // External search/MCP functions remain available; this hosted tool cannot run on Copilot.
    if (["web_search", "web_search_preview"].includes(tool.type)) {
      changes.push({ action: "omit_unsupported_tool", path: tool.type }); return;
    }
    if (tool.type === "namespace") {
      if (!Array.isArray(tool.tools) || typeof tool.name !== "string") reject("Invalid tool namespace");
      return tool.tools.forEach(t => visitTool(t, tool.name, source));
    }
    if (!["function", "custom"].includes(tool.type) || typeof tool.name !== "string") reject(`Unsupported Claude tool type: ${tool.type}`);
    // "functions" is the Responses default namespace: OpenAI returns its calls
    // without a namespace, and Claude-native Codex requests define them flat.
    const ns = namespace === "functions" ? undefined : namespace;
    const name = toolName(tool.name, ns), existing = toolMap.get(name);
    const schema = tool.type === "custom" ? { type: "object", properties: { input: { type: "string", description: "The complete raw tool input." } }, required: ["input"], additionalProperties: false }
      : tool.parameters ?? { type: "object", properties: {} };
    const definition = { name, description: tool.description ?? "", input_schema: schema };
    if (existing) {
      if (existing.source === "tools") {
        if (source === "tools") reject("Duplicate tool name");
        // The current top-level catalog is authoritative over tools carried in history.
        if (!changes.some(c => c.action === "omit_duplicate_tool")) changes.push({ action: "omit_duplicate_tool", path: "input.additional_tools" });
        return;
      }
      // A later additional_tools item supersedes an earlier definition.
      tools[existing.index] = definition;
      toolMap.set(name, { ...existing, name: tool.name, namespace: ns, type: tool.type });
      return;
    }
    toolMap.set(name, { name: tool.name, namespace: ns, type: tool.type, source, index: tools.length });
    tools.push(definition);
  };
  (payload.tools ?? []).forEach(t => visitTool(t));
  const input = typeof payload.input === "string" ? [{ role: "user", content: payload.input }] : payload.input;
  if (!Array.isArray(input)) reject("Claude requires input messages");
  // Codex can deliver tool definitions as history items instead of top-level
  // tools. Claude only accepts top-level tools, so register them before
  // resolving any historical tool calls.
  const additional = input.filter(item => item?.type === "additional_tools");
  for (const item of additional) {
    if (!Array.isArray(item.tools)) reject("Invalid additional_tools input item");
    item.tools.forEach(t => visitTool(t, undefined, "additional_tools"));
  }
  if (additional.length) changes.push({ action: "translate_additional_tools", path: "input.additional_tools" });
  const resolveTool = item => {
    const direct = toolName(item.name, item.namespace === "functions" ? undefined : item.namespace);
    if (toolMap.has(direct)) return direct;
    const matched = [...toolMap].filter(([, t]) => t.name === item.name || `${t.namespace}.${t.name}` === item.name);
    // Old tool definitions can disappear from later turns; retain historical calls.
    return matched.length === 1 ? matched[0][0] : direct;
  };
  const messages = [], system = [];
  const finishAssistant = () => {
    const last = messages.at(-1);
    if (last?.role !== "assistant") return;
    let count = 0;
    // A cancelled/truncated response can leave completed reasoning items in
    // Codex history without the following text/tool call. Claude rejects an
    // assistant message ending in thinking, including in earlier turns.
    while (["thinking", "redacted_thinking"].includes(last.content.at(-1)?.type)) { last.content.pop(); count++; }
    if (count) changes.push({ action: "omit_trailing_thinking", path: `messages.${messages.length - 1}.content`, count });
    if (!last.content.length) messages.pop();
  };
  const append = (role, blocks) => {
    if (!blocks.length) return;
    if (role === "user") finishAssistant();
    if (messages.at(-1)?.role === role) messages.at(-1).content.push(...blocks);
    else messages.push({ role, content: blocks });
  };
  if (payload.instructions) system.push(...content(payload.instructions));
  for (const item of input) {
    if (!item || typeof item !== "object" || Array.isArray(item)) reject("Invalid Claude input item");
    if (item.type === "additional_tools") continue;
    if (item.type === "reasoning") {
      if (isClaudeReasoning(item)) {
        let stored;
        try { stored = JSON.parse(Buffer.from(item.encrypted_content.slice(opaquePrefix.length), "base64").toString("utf8")); }
        catch { reject("Invalid Claude reasoning envelope"); }
        if (stored.model?.replaceAll(".", "-") === payload.model.replaceAll(".", "-") && ["thinking", "redacted_thinking"].includes(stored.block?.type)) append("assistant", [stored.block]);
        else changes.push({ action: "omit_incompatible_reasoning", path: "input.reasoning" });
      } else changes.push({ action: "omit_incompatible_reasoning", path: "input.reasoning" });
    } else if (["function_call", "custom_tool_call"].includes(item.type)) {
      let args;
      try { args = item.type === "custom_tool_call" ? { input: item.input } : JSON.parse(item.arguments); }
      catch { reject("Invalid function call arguments in Claude history"); }
      append("assistant", [{ type: "tool_use", id: item.call_id, name: resolveTool(item), input: args }]);
    } else if (["function_call_output", "custom_tool_call_output"].includes(item.type)) {
      if (typeof item.call_id === "string" && item.call_id.length) {
        append("user", [{ type: "tool_result", tool_use_id: item.call_id, content: content(item.output) }]);
      } else if (item.call_id == null && typeof item.name === "string" && item.name.length) {
        // Codex injects named tool context (including chat delegation) without a
        // corresponding call. Preserve it as user context, not a tool result.
        append("user", [{ type: "text", text: `Tool context: ${item.namespace ? `${item.namespace}.` : ""}${item.name}` }, ...content(item.output)]);
        changes.push({ action: "translate_tool_context", path: "input.tool_output" });
      } else reject("Claude tool results require call_id or a named tool context");
    } else if (item.type === "message" || !item.type && item.role) {
      if (["system", "developer"].includes(item.role)) system.push(...content(item.content));
      else if (["user", "assistant"].includes(item.role)) append(item.role, content(item.content));
      else reject(`Unsupported Claude message role: ${item.role}`);
    } else reject(`Unsupported Claude input item: ${item.type}`);
  }
  finishAssistant();
  if (!messages.length || messages[0].role !== "user") reject("Claude history must start with a user message");
  const requested = payload.reasoning?.effort;
  const effort = requested ?? "high";
  if (![...levels, "none"].includes(effort)) reject(`Claude does not support reasoning effort ${effort}; use low, medium, high, xhigh or max`);
  const maxTokens = payload.max_output_tokens ?? 16000;
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > 128000) reject("Claude max_output_tokens must be between 1 and 128000");
  const result = { model: payload.model, messages, max_tokens: maxTokens, stream: payload.stream === true,
    thinking: { type: effort === "none" ? "disabled" : "adaptive" }, output_config: { effort: effort === "none" ? "low" : effort } };
  if (system.length) result.system = system;
  if (tools.length) result.tools = tools;
  if (payload.tool_choice && payload.tool_choice !== "auto") {
    if (payload.tool_choice === "none") result.tool_choice = { type: "none" };
    else if (payload.tool_choice === "required") result.tool_choice = { type: "any" };
    else if (typeof payload.tool_choice === "object" && ["function", "custom"].includes(payload.tool_choice.type)) {
      const name = resolveTool(payload.tool_choice);
      if (!toolMap.has(name)) reject("Unknown selected Claude tool");
      result.tool_choice = { type: "tool", name };
    } else reject("Unsupported Claude tool_choice");
    if (["any", "tool"].includes(result.tool_choice.type) && effort !== "none") reject("Forced tool choice requires reasoning.effort=none on Claude");
  }
  if (payload.parallel_tool_calls === false && tools.length) result.tool_choice = { type: "auto", ...result.tool_choice, disable_parallel_tool_use: true };
  if (payload.text?.format && payload.text.format.type !== "text") {
    if (payload.text.format.type !== "json_schema") reject("Claude requires a JSON schema for structured output");
    result.output_config.format = { type: "json_schema", schema: payload.text.format.schema };
  }
  if (typeof payload.prompt_cache_key === "string" && payload.prompt_cache_key) {
    // Claude caches identical prefixes rather than accepting OpenAI's cache key.
    // Keep breakpoints on existing blocks; never alter prompt text to manufacture a key.
    for (const block of [result.tools?.at(-1), result.system?.at(-1), result.messages.at(-1)?.content.at(-1)]) {
      if (block && !["thinking", "redacted_thinking"].includes(block.type)) block.cache_control = { type: "ephemeral" };
    }
    changes.push({ action: "translate_cache_control", path: "prompt_cache_key" });
  }
  for (const field of ["service_tier", "store", "include", "temperature", "top_p", "text.verbosity"]) {
    if (field === "text.verbosity" ? payload.text?.verbosity !== undefined : payload[field] !== undefined) changes.push({ action: "omit_unsupported_parameter", path: field });
  }
  return { payload: result, toolMap, effort, changes };
}

// Anthropic input excludes cache reads/writes. Responses input includes both.
export function claudeUsage(usage) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const regular = count(usage?.input_tokens), cached = count(usage?.cache_read_input_tokens), writes = count(usage?.cache_creation_input_tokens);
  const output = count(usage?.output_tokens);
  const input = regular !== null && cached !== null && writes !== null ? regular + cached + writes : null;
  return { input_tokens: input, output_tokens: output, total_tokens: input !== null && output !== null ? input + output : null,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: writes },
    output_tokens_details: { reasoning_tokens: null } };
}

function outputItem(block, model, toolMap, id) {
  id ??= `${block.type === "text" ? "msg" : block.type === "tool_use" ? toolMap.get(block.name)?.type === "custom" ? "ctc" : "fc" : "rs"}_${randomUUID()}`;
  if (block.type === "text") return { type: "message", id, role: "assistant", status: "completed", content: [{ type: "output_text", text: block.text, annotations: [] }] };
  if (["thinking", "redacted_thinking"].includes(block.type)) return { type: "reasoning", id,
    summary: block.thinking ? [{ type: "summary_text", text: block.thinking }] : [], encrypted_content: packet(model, block) };
  if (block.type === "tool_use") {
    const tool = toolMap.get(block.name);
    if (!tool) throw new Error("Claude returned an unknown tool");
    const common = { id, status: "completed", call_id: block.id, name: tool.name, ...(tool.namespace ? { namespace: tool.namespace } : {}) };
    if (tool.type === "custom") {
      if (typeof block.input?.input !== "string") throw new Error("Claude returned invalid custom tool input");
      return { ...common, type: "custom_tool_call", input: block.input.input };
    }
    return { ...common, type: "function_call", arguments: JSON.stringify(block.input) };
  }
  throw new Error(`Unsupported Claude response block: ${block.type}`);
}
function responseStatus(stop) { return ["end_turn", "stop_sequence", "tool_use"].includes(stop) ? "completed" : "incomplete"; }
function responseObject(message, output, status = responseStatus(message.stop_reason)) {
  const usage = claudeUsage(message.usage);
  // Codex's Responses decoder accepts absent optional details, but not null
  // counters. Do not invent a zero reasoning count to satisfy that decoder.
  const wireUsage = usage.input_tokens !== null && usage.output_tokens !== null ? {
    input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, total_tokens: usage.total_tokens,
    input_tokens_details: usage.input_tokens_details
  } : undefined;
  return { id: `resp_${message.id}`, object: "response", created_at: Math.floor(Date.now() / 1000), model: message.model,
    status, output, error: null, incomplete_details: status === "incomplete" ? { reason: message.stop_reason === "max_tokens" ? "max_output_tokens" : "content_filter" } : null,
    ...(wireUsage ? { usage: wireUsage } : {}) };
}
export function claudeResponse(message, toolMap) {
  if (message.type !== "message" || !Array.isArray(message.content) || !message.stop_reason) throw new Error("Invalid Claude response");
  return responseObject(message, message.content.map(block => outputItem(block, message.model, toolMap)));
}

async function* events(body) {
  const decoder = new StringDecoder("utf8"); let pending = "";
  const decode = frame => {
    const data = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
    return data ? JSON.parse(data) : null;
  };
  for await (const chunk of body) {
    pending += decoder.write(Buffer.from(chunk));
    let boundary;
    while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
      const frame = pending.slice(0, boundary.index); pending = pending.slice(boundary.index + boundary[0].length);
      const event = decode(frame); if (event) yield event;
    }
    if (pending.length > 5_000_000) throw new Error("Claude SSE frame exceeds size limit");
  }
  pending += decoder.end();
  if (pending.trim()) throw new Error("Truncated Claude SSE frame");
}

export async function* claudeResponseStream(body, toolMap, requestedModel) {
  let sequence = 0, message, terminal = false;
  const blocks = new Map(), output = [];
  const emit = (type, rest) => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...rest })}\n\n`;
  for await (const event of events(body)) {
    if (event.type === "ping") continue;
    if (event.type === "error") {
      const response = { ...responseObject(message ?? { id: randomUUID() }, [], "failed"), error: { code: event.error?.type ?? "upstream_error", message: event.error?.message ?? "Claude stream failed" } };
      yield emit("response.failed", { response }); terminal = true; break;
    }
    if (event.type === "message_start") {
      if (message) throw new Error("Duplicate Claude message_start");
      message = { ...event.message };
      const response = responseObject(message, [], "in_progress");
      yield emit("response.created", { response }); yield emit("response.in_progress", { response });
    } else if (event.type === "content_block_start") {
      if (!message || blocks.has(event.index)) throw new Error("Invalid Claude block order");
      const block = structuredClone(event.content_block), index = output.length;
      const item = outputItem(block.type === "tool_use" ? { ...block, input: toolMap.get(block.name)?.type === "custom" ? { input: "" } : {} } : block, requestedModel, toolMap);
      if (item.type === "function_call") item.arguments = "";
      if (item.type === "message") item.content = [];
      if (item.type === "reasoning") { item.summary = []; delete item.encrypted_content; }
      if (item.status) item.status = "in_progress";
      output.push(item); blocks.set(event.index, { block, item, index, json: "", stopped: false });
      yield emit("response.output_item.added", { output_index: index, item: structuredClone(item) });
      if (block.type === "text") {
        yield emit("response.content_part.added", { item_id: item.id, output_index: index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
        if (block.text) yield emit("response.output_text.delta", { item_id: item.id, output_index: index, content_index: 0, delta: block.text });
      } else if (block.type === "thinking") {
        yield emit("response.reasoning_summary_part.added", { item_id: item.id, output_index: index, summary_index: 0, part: { type: "summary_text", text: "" } });
        if (block.thinking) yield emit("response.reasoning_summary_text.delta", { item_id: item.id, output_index: index, summary_index: 0, delta: block.thinking });
      }
    } else if (["content_block_delta", "content_block_stop"].includes(event.type)) {
      const state = blocks.get(event.index);
      if (!state || state.stopped) throw new Error("Invalid Claude content block sequence");
      const { block, item, index } = state, common = { item_id: item.id, output_index: index };
      if (event.type === "content_block_delta") {
        const delta = event.delta;
        if (delta.type === "text_delta" && block.type === "text") {
          block.text += delta.text; yield emit("response.output_text.delta", { ...common, content_index: 0, delta: delta.text });
        } else if (delta.type === "thinking_delta" && block.type === "thinking") {
          block.thinking += delta.thinking; yield emit("response.reasoning_summary_text.delta", { ...common, summary_index: 0, delta: delta.thinking });
        } else if (delta.type === "signature_delta" && block.type === "thinking") block.signature = (block.signature ?? "") + delta.signature;
        else if (delta.type === "input_json_delta" && block.type === "tool_use") {
          state.json += delta.partial_json;
          if (item.type === "function_call") yield emit("response.function_call_arguments.delta", { ...common, delta: delta.partial_json });
        } else throw new Error(`Unsupported Claude delta: ${delta.type}`);
      } else {
        state.stopped = true;
        if (block.type === "tool_use" && state.json) block.input = JSON.parse(state.json);
        const done = outputItem(block, requestedModel, toolMap, item.id); output[index] = done;
        if (block.type === "text") {
          yield emit("response.output_text.done", { ...common, content_index: 0, text: block.text });
          yield emit("response.content_part.done", { ...common, content_index: 0, part: done.content[0] });
        } else if (block.type === "thinking") {
          yield emit("response.reasoning_summary_text.done", { ...common, summary_index: 0, text: block.thinking });
          yield emit("response.reasoning_summary_part.done", { ...common, summary_index: 0, part: { type: "summary_text", text: block.thinking } });
        } else if (block.type === "tool_use") {
          if (done.type === "custom_tool_call") yield emit("response.custom_tool_call_input.delta", { ...common, delta: done.input });
          else if (!state.json) yield emit("response.function_call_arguments.delta", { ...common, delta: done.arguments });
          yield emit(done.type === "custom_tool_call" ? "response.custom_tool_call_input.done" : "response.function_call_arguments.done",
            { ...common, ...(done.type === "custom_tool_call" ? { input: done.input } : { arguments: done.arguments }) });
        }
        // Keep deltas live, but commit history only after message_stop. Codex
        // retains done items across transport retries, including signed thinking.
      }
    } else if (event.type === "message_delta") {
      if (!message) throw new Error("Claude message_delta before message_start");
      Object.assign(message, event.delta); message.usage = { ...message.usage, ...event.usage };
    } else if (event.type === "message_stop") {
      if (!message?.stop_reason || [...blocks.values()].some(s => !s.stopped)) throw new Error("Incomplete Claude message");
      for (const [index, item] of output.entries()) yield emit("response.output_item.done", { output_index: index, item });
      const response = responseObject(message, output);
      yield emit(`response.${response.status}`, { response }); terminal = true; break;
    } else throw new Error(`Unsupported Claude stream event: ${event.type}`);
  }
  if (!terminal) throw new Error("Claude stream ended before message_stop");
}

export async function adaptClaudeUpstream(upstream, adaptation) {
  if (upstream.statusCode >= 400) return upstream;
  const headers = { ...upstream.headers };
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) delete headers[name];
  const sse = /^text\/event-stream\b/i.test(upstream.headers["content-type"] ?? "");
  if (sse) {
    headers["content-type"] = "text/event-stream; charset=utf-8";
    return { ...upstream, headers, body: claudeResponseStream(upstream.body, adaptation.toolMap, adaptation.payload.model) };
  }
  const chunks = []; let size = 0;
  for await (const chunk of upstream.body) {
    size += Buffer.byteLength(chunk); if (size > 16_000_000) throw new Error("Claude response exceeds size limit"); chunks.push(Buffer.from(chunk));
  }
  const response = claudeResponse(JSON.parse(Buffer.concat(chunks).toString("utf8")), adaptation.toolMap);
  headers["content-type"] = "application/json";
  return { ...upstream, headers, body: (async function* () { yield JSON.stringify(response); })() };
}
