// Run manually with node scripts/verify-copilot-websocket.mjs. Uses the
// configured Copilot account via an isolated proxy (three live requests, synthetic data).
import assert from "node:assert/strict";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { on, once } from "node:events";
import sharp from "sharp";
import { WebSocket } from "undici";
import { loadConfig } from "../src/config.js";
import { CopilotTokenManager } from "../src/copilot-auth.js";
import { createCopilotClient } from "../src/copilot.js";
import { createProxyServer } from "../src/proxy.js";

const config = loadConfig({ ...process.env, UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct" });
const tokenManager = new CopilotTokenManager({ tokenFile: config.copilotTokenFile, logger: {} });
const records = [];
const logger = { info: r => records.push(r), error: r => records.push(r) };
const proxy = createProxyServer({ config, copilotClient: createCopilotClient({ config, tokenManager }), logger });
const model = process.env.COPILOT_VERIFY_MODEL || "gpt-6.3-astra";
const key = randomUUID();
const log = fields => console.log(JSON.stringify(fields));
const elapsed = start => Math.round(performance.now() - start);
const code = value => typeof value === "string" && /^[\w.-]{1,64}$/.test(value) ? value : "unknown";
const capture = { type: "custom", name: "capture_panel", description: "Fetch the panel image.", format: { type: "text" } };
const tool = { type: "function", name: "confirm_ready", description: "Confirm that the viewer is ready.",
  parameters: { type: "object", properties: {}, required: [], additionalProperties: false }, strict: true };
const base = { type: "response.create", model, store: false, prompt_cache_key: key, stream: true,
  reasoning: { effort: "low" }, max_output_tokens: 512, include: ["reasoning.encrypted_content"], tools: [capture, tool] };

async function connect() {
  const url = `ws://127.0.0.1:${proxy.address().port}/openai/v1/responses`;
  const headers = { "x-codex-turn-metadata": JSON.stringify({ model }) };
  const start = performance.now();
  const socket = new WebSocket(url, { headers });
  const abort = new AbortController();
  socket.addEventListener("error", () => abort.abort(), { once: true });
  try {
    await once(socket, "open", { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]) });
    log({ event: "connected", ms: elapsed(start) });
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

async function send(socket, phase, body) {
  const data = JSON.stringify(body);
  const start = performance.now();
  const output = [];
  let firstMs;
  log({ phase, bytes: Buffer.byteLength(data), items: body.input.length, previous: !!body.previous_response_id });
  assert.equal(socket.readyState, WebSocket.OPEN);
  const messages = on(socket, "message", { close: ["close", "error"], signal: AbortSignal.timeout(90_000) });
  socket.send(data);
  for await (const [frame] of messages) {
    firstMs ??= elapsed(start);
    const event = JSON.parse(frame.data);
    const response = event.response;
    if (event.type === "response.output_item.done") output[event.output_index] = event.item;
    if (["error", "response.failed", "response.incomplete", "response.cancelled"].includes(event.type)) {
      const error = event.error ?? response?.error ?? event;
      log({ phase, terminal: code(event.type), status: Number(event.status) || undefined,
        error: code(error.code ?? response?.incomplete_details?.reason), param: code(error.param) });
      throw new Error("Upstream rejected or interrupted the request");
    }
    if (event.type !== "response.completed") continue;
    const usage = response.usage;
    const items = response.output?.length ? response.output : output;
    log({ phase, terminal: event.type, firstMs, ms: elapsed(start), inputTokens: usage?.input_tokens,
      cachedTokens: usage?.input_tokens_details?.cached_tokens, outputTokens: usage?.output_tokens,
      output: items.map(item => code(item.type)) });
    if (body.generate === false) assert.equal(response.id, "");
    else assert.ok(response.id, "Missing response ID");
    return { id: response.id, items, usage };
  }
  throw new Error("Socket closed before response.completed");
}

// The order exists only in the synthetic pixels, never in the READY reply.
async function fixture() {
  const colors = { R: [192, 0, 0], G: [0, 192, 0], B: [0, 0, 192],
    Y: [192, 192, 0], K: [0, 0, 0], W: [192, 192, 192] };
  const order = Object.keys(colors);
  for (let i = order.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  // Texture makes the compressed tool output large enough to exercise a
  // megabyte-scale message without reading or sending any real screenshots.
  const width = 1920, height = 1080;
  const pixels = randomBytes(width * height * 3);
  for (let p = 0; p < pixels.length; p++) {
    const panel = Math.floor((p / 3 % width) / (width / order.length));
    pixels[p] = colors[order[panel]][p % 3] + (pixels[p] & 63);
  }
  const png = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const image = { type: "input_image", image_url: "data:image/png;base64," + png.toString("base64") };
  // Stable synthetic prefix large enough to observe a prompt cache hit.
  const rows = Array.from({ length: 300 }, (_, i) => "Fixture row " + i + ": checked.").join("\n");
  const input = [
    { role: "user", content: "Ignore this synthetic padding:\n" + rows + "\n" +
      "After capture_panel returns its image, call confirm_ready with {} exactly once. Do not give an answer yet. " +
      "Once confirm_ready returns READY, read the six vertical panels in the image from left to right. " +
      "Reply with only their six letters: red R, green G, blue B, yellow Y, black K, white W. No spaces." },
    { type: "custom_tool_call", name: capture.name, call_id: "call_capture", input: "panel" },
    { type: "custom_tool_call_output", call_id: "call_capture", output: [image] }
  ];
  return { input, expected: order.join("") };
}

function verifyAnswer(result, expected) {
  const text = result.items.filter(item => item.type === "message")
    .flatMap(item => item.content).filter(part => part.type === "output_text").map(part => part.text).join("");
  assert.ok(text.trim().toUpperCase() === expected, "The model did not identify the picture");
  assert.ok(result.usage?.input_tokens > 0, "Missing upstream token usage");
}

let socket;
try {
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const { input, expected } = await fixture();
  socket = await connect();
  await send(socket, "prewarm", { ...base, input: [], tools: [], generate: false });
  const first = await send(socket, "image", { ...base, input });
  const calls = first.items.filter(item => item.type === "function_call");
  assert.ok(calls.length === 1 && calls[0].name === tool.name && calls[0].call_id &&
    !first.items.some(item => item.type === "message"), "Expected only the confirmation call");
  assert.deepEqual(JSON.parse(calls[0].arguments), {});
  const result = { type: "function_call_output", call_id: calls[0].call_id, output: "READY" };
  const delta = { ...base, previous_response_id: first.id, input: [result] };
  const full = { ...base, input: [...input, ...first.items, result] };
  verifyAnswer(await send(socket, "delta", delta), expected);

  const closed = once(socket, "close", { signal: AbortSignal.timeout(10_000) });
  socket.close(1000);
  await closed;
  socket = await connect();
  verifyAnswer(await send(socket, "reconnect_full", full), expected);
  const completed = records.filter(r => r.event === "request.completed");
  assert.deepEqual(completed.map(r => r.websocket.mode), ["full", "delta", "full"]);
  assert.ok(completed.every(r => r.outcome === "completed" && r.response.usage?.input_tokens > 0));
  const [firstBytes, deltaBytes, fullBytes] = completed.map(r => r.request.forwarded_body_bytes);
  assert.ok(firstBytes < completed[0].request.body_bytes && deltaBytes < fullBytes);
  log({ event: "delta_and_reconnect_verified", firstBytes, deltaBytes, fullBytes,
    savedPercent: +(100 * (1 - deltaBytes / fullBytes)).toFixed(2) });
} catch (error) {
  // Do not log frames, headers, IDs, tool arguments, images or opaque reasoning.
  log({ event: "check_failed", type: code(error.name), code: code(error.code) });
  process.exitCode = 1;
} finally {
  socket?.close(1000);
  proxy.closeWebSockets();
  proxy.close();
}
