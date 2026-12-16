import { randomUUID } from "node:crypto";
import { createInputReader } from "./response-input.js";
import { request as undiciRequest } from "undici";
import WebSocket from "ws";
import { copilotClientHeaders } from "./copilot-auth.js";
import { isClaudeReasoning } from "./claude.js";
import { isGeminiReasoning } from "./gemini.js";

function isUserInput(item) {
  if (!item || item.role !== "user" || item.type && item.type !== "message") return false;
  const provenance = item.internal_chat_message_metadata_passthrough?.content_item_metadata;
  if (Array.isArray(provenance) && provenance.length && !provenance.some(part => part?.provenance?.type === "user")) return false;
  const parts = typeof item.content === "string" ? [{ text: item.content }] : item.content;
  // Codex also uses user messages for injected instructions and ambient state.
  return Array.isArray(parts) && parts.length > 0 && !parts.some(part => typeof part?.text === "string" &&
    /^(?:# AGENTS\.md instructions\b|<user_instructions>|<environment_context>|<turn_aborted>|<external_browser_tabs>|<user_shell_command>|<skill(?:\s|>))/i.test(part.text.trimStart()));
}

export function imageField(item) {
  if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") return "output";
  if (item?.type === "message" || !item?.type && item?.role) return "content";
}

// Track the boundary in one forward pass. Until the next real user input,
// tool screenshots and follow-up instructions can still belong to this turn.
class InputTurns {
  firstById = new Map();
  groupStart;
  start = 0;

  visit(item, index) {
    const id = item?.internal_chat_message_metadata_passthrough?.turn_id;
    const tagged = typeof id === "string" && id.length > 0;
    if (tagged && !this.firstById.has(id)) this.firstById.set(id, index);
    if (!isUserInput(item)) {
      if (item?.type !== "additional_tools" &&
        !((!item?.type || item.type === "message") && ["user", "system", "developer"].includes(item?.role))) {
        this.groupStart = undefined;
      }
      return;
    }
    // Without IDs, adjacent user messages can be separate attachments and text.
    this.groupStart ??= index;
    this.start = tagged ? this.firstById.get(id) : this.groupStart;
    // An adjacent, untagged follow-up could still extend this group.
    return Math.min(this.start, this.groupStart);
  }
}

export function createResponsesParser({ pruneImages = false } = {}) {
  let turns, cursor = 0, droppedImages = false;
  const reader = createInputReader((input, index) => {
    // Keep the prompt prefix stable across user turns unless pruning is enabled.
    if (!pruneImages) return;
    if (index === 0) {
      turns = new InputTurns();
      cursor = 0;
    }
    const boundary = turns.visit(input[index], index);
    if (boundary === undefined) return;
    for (; cursor < boundary; cursor++) {
      const item = input[cursor];
      const field = imageField(item);
      if (!field || !Array.isArray(item[field])) continue;
      for (const part of item[field]) {
        if (part?.type !== "input_image") continue;
        // Release base64 now, but keep the original part type and field names
        // for telemetry until the adapter substitutes the text placeholder.
        if ("image_url" in part) part.image_url = undefined;
        droppedImages = true;
      }
    }
  });
  return {
    write(chunk) {
      reader.write(chunk);
      return droppedImages;
    },
    end() {
      // Never forward a partially stripped image if a retired turn ID recurs.
      return { payload: reader.end(), turnStart: Math.max(cursor, turns?.start ?? 0) };
    }
  };
}

export function omitPreviousTurnImages(payload, start) {
  const input = payload.input;
  if (!Array.isArray(input)) return { payload, changes: [] };
  if (start === undefined) {
    const turns = new InputTurns();
    input.forEach((item, index) => turns.visit(item, index));
    start = turns.start;
  }
  if (!start) return { payload, changes: [] };
  let count = 0;
  const rewritten = input.map((item, index) => {
    if (index >= start || !item) return item;
    const field = imageField(item);
    if (!field || !Array.isArray(item[field]) || !item[field].some(part => part?.type === "input_image")) return item;
    return { ...item, [field]: item[field].map(part => {
      if (part?.type !== "input_image") return part;
      count++;
      // Keep message/tool-result structure and surrounding text intact, even
      // for image-only results. Never edit the client's persisted transcript.
      return { type: "input_text", text: "[Image from an earlier user turn omitted by proxy.]" };
    }) };
  });
  return count ? { payload: { ...payload, input: rewritten },
    changes: [{ action: "omit_previous_turn_images", path: "input", count }] } : { payload, changes: [] };
}

export function adaptCopilotResponses(payload) {
  const changes = [];
  let result = { ...payload };
  const omit = field => {
    if (Object.hasOwn(result, field)) {
      delete result[field];
      changes.push({ action: "omit_unsupported_parameter", path: field });
    }
  };
  omit("service_tier");
  if (result.model === "gpt-6-astra") {
    for (const field of ["temperature", "top_p", "top_logprobs", "logprobs"]) omit(field);
    if (Array.isArray(result.include) && result.include.includes("message.output_text.logprobs")) {
      result.include = result.include.filter(value => value !== "message.output_text.logprobs");
      changes.push({ action: "omit_unsupported_parameter", path: "include.logprobs" });
    }
  }
  if (Array.isArray(result.input)) {
    result.input = result.input.flatMap((item, index) => {
      // Adapter envelopes are not OpenAI encrypted reasoning. Keep all other
      // reasoning and visible history unchanged when switching back to GPT.
      if (isClaudeReasoning(item) || isGeminiReasoning(item)) {
        changes.push({ action: "omit_incompatible_reasoning", path: `input.${index}` });
        return [];
      }
      // Older proxy versions used function IDs for Claude custom tool calls.
      if (item?.type === "custom_tool_call" && /^fc_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.id ?? "") && item.call_id?.startsWith("toolu_")) {
        changes.push({ action: "repair_claude_custom_tool_id", path: `input.${index}.id` });
        return [{ ...item, id: item.id.replace(/^fc_/, "ctc_") }];
      }
      return [item];
    });
  }
  // A generic 400 is not sufficient evidence to delete context or replay a paid request.
  return { payload: result, changes };
}

export function createCopilotClient({ config, tokenManager, requestImpl = undiciRequest }) {
  const baseUrl = config.copilotAccountType === "individual" ? "https://api.githubcopilot.com"
    : `https://api.${config.copilotAccountType}.githubcopilot.com`;

  async function request(path, options, telemetry) {
    const pathname = new URL(path, "http://localhost").pathname;
    const suffix = path.replace(/^\/openai\/v1/, "");
    const url = new URL(`${baseUrl}${suffix}`);
    telemetry?.stage("authentication");
    let token = await tokenManager.getAccessToken();
    for (let attempt = 1; attempt <= 2; attempt++) {
      telemetry?.stage("upstream_headers");
      const upstreamRequestId = randomUUID();
      const headers = {
        ...copilotClientHeaders,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: options.stream ? "text/event-stream" : "application/json",
        "accept-encoding": "identity",
        "copilot-integration-id": "vscode-chat",
        "openai-intent": "conversation-panel",
        "x-vscode-user-agent-library-version": "electron-fetch",
        "x-request-id": upstreamRequestId,
        ...(suffix === "/v1/messages" ? { "anthropic-version": "2023-06-01" } : {}),
        ...(options.method === "POST" ? { "x-initiator": "agent" } : {}),
        ...(options.hasImages ? { "copilot-vision-request": "true" } : {})
      };
      telemetry?.event("upstream.request", { attempt, upstream_request_id: upstreamRequestId,
        endpoint: pathname.replace(/^\/openai\/v1/, ""), auth_retry: attempt > 1 });
      const upstream = await requestImpl(url, {
        method: options.method, body: options.body, headers,
        headersTimeout: options.headersTimeout ?? config.upstreamHeadersTimeoutMs,
        bodyTimeout: config.upstreamBodyTimeoutMs, signal: options.signal
      });
      telemetry?.event("upstream.response", { attempt, status_code: upstream.statusCode,
        upstream_request_id: upstreamRequestId,
        upstream_response_id: safeRequestId(upstream.headers["x-request-id"]) });
      if (attempt === 1 && [401, 403].includes(upstream.statusCode)) {
        // Only replay explicit auth rejections, never ambiguous transport errors,
        // rate limits or a response whose stream has started.
        await upstream.body.dump();
        telemetry?.stage("authentication");
        token = await tokenManager.getAccessToken({ staleToken: token });
        continue;
      }
      return upstream;
    }
  }

  async function checkReady() {
    const upstream = await request("/openai/v1/models", { method: "GET" });
    await upstream.body.dump();
    return { ok: upstream.statusCode === 200, provider: "github-copilot", transport: "direct",
      statusCode: upstream.statusCode };
  }
  async function openWebSocket(signal) {
    const url = new URL("/responses", baseUrl);
    url.protocol = "wss:";
    const id = randomUUID();
    const token = await tokenManager.getAccessToken();
    signal.throwIfAborted();
    // The connection may receive its first tool image several requests later.
    // Only send proxy-owned headers; the incoming upgrade belongs to Codex.
    return new WebSocket(url, {
      signal, handshakeTimeout: config.upstreamHeadersTimeoutMs,
      headers: {
        ...copilotClientHeaders, authorization: `Bearer ${token}`,
        "copilot-integration-id": "vscode-chat", "openai-intent": "conversation-panel",
        "x-github-api-version": "2025-05-01", "x-interaction-id": randomUUID(),
        "x-request-id": id, "x-agent-task-id": id, "x-interaction-type": "conversation-panel",
        "copilot-vision-request": "true"
      }
    });
  }
  return { request, checkReady, openWebSocket, baseUrl };
}

function safeRequestId(value) {
  return typeof value === "string" && /^[\w.:-]{1,160}$/.test(value) ? value : null;
}
