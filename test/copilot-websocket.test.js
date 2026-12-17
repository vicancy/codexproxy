import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import sharp from "sharp";
import { WebSocket, WebSocketServer } from "ws";
import { loadConfig } from "../src/config.js";
import { createProxyServer } from "../src/proxy.js";
import { normalizeRecord } from "../src/dashboard/metrics.js";

const model = "gpt-6.3-astra";
const request = { type: "response.create", model, stream: true, store: false, input: [{ role: "user", content: "PRIVATE" }] };
const completed = id => ({ type: "response.completed", response: { id, status: "completed", model, output: [],
  usage: { input_tokens: 2048, input_tokens_details: { cached_tokens: 2000 }, output_tokens: 8 } } });
const send = (socket, value) => socket.send(JSON.stringify(value));
const read = async socket => {
  const [msg, binary] = await once(socket, "message", { signal: AbortSignal.timeout(3000) });
  assert.equal(binary, false);
  return JSON.parse(msg.toString());
};

async function setup(t, env = {}, openWebSocket) {
  const records = [], peers = [], frames = [];
  const backend = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(backend, "listening");
  backend.on("connection", ws => {
    peers.push(ws);
    ws.on("message", data => frames.push(JSON.parse(data.toString())));
  });
  const config = loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct",
    STICKY_HIGH_MODELS: model, ...env });
  const server = createProxyServer({
    config, logger: { info: r => records.push(r), error: r => records.push(r) },
    copilotClient: { openWebSocket: openWebSocket ?? (() => new WebSocket("ws://127.0.0.1:" + backend.address().port)),
      async request() { return { statusCode: 200, headers: { "content-type": "application/json" }, body: ["{}"] }; } }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeWebSockets();
    for (const peer of peers) peer.terminate();
    await Promise.all([server, backend].map(s => new Promise(resolve => s.close(resolve))));
  });
  const url = "ws://127.0.0.1:" + server.address().port + "/openai/v1/responses";
  const connect = async () => {
    const ws = new WebSocket(url, { headers: { originator: "codex", "x-codex-turn-metadata": JSON.stringify({ model }) } });
    await once(ws, "open");
    return ws;
  };
  return { url, connect, peers, frames, records, done: () => records.filter(r => r.event === "request.completed") };
}

async function closedRecord(t, records, request) {
  const matches = () => records.filter(r => r.event === "websocket.closed"
    && r.websocket.connection_id === request.websocket.connection_id);
  await t.waitFor(() => assert.equal(matches().length, 1), { timeout: 3000, interval: 10 });
  return matches()[0];
}

test("local warmup, tool images and incremental usage share a Copilot socket but not request state", async t => {
  const { connect, peers, frames, records, done } = await setup(t);
  const client = await connect();
  send(client, { ...request, generate: false, input: [] });
  assert.equal((await read(client)).response.id, "");
  assert.equal(records.some(r => r.event === "request.started"), false);

  const png = await sharp({ create: { width: 128, height: 64, channels: 4, background: "#12345677" } })
    .png({ compressionLevel: 0 }).toBuffer();
  const image = { type: "input_image", image_url: "data:image/png;base64," + png.toString("base64") };
  const full = { ...request, service_tier: "fast", reasoning: { effort: "low" }, client_metadata: { key: "PRIVATE" },
    input: [...request.input, { type: "custom_tool_call_output", call_id: "a", output: [image] }] };
  send(client, full);
  const first = await read(peers[0]);
  assert.equal(first.type, "response.create");
  assert.equal(first.reasoning.effort, "high");
  assert.equal(first.stream, undefined);
  assert.equal(first.service_tier, undefined);
  assert.equal(first.client_metadata, undefined);
  assert.equal(first.store, false);
  assert.match(first.input[1].output[0].image_url, /^data:image\/webp;base64,/);
  send(peers[0], completed("resp_one"));
  assert.deepEqual(await read(client), completed("resp_one"));

  const delta = { ...request, previous_response_id: "resp_one",
    input: [{ type: "function_call_output", call_id: "b", output: "READY" }] };
  send(client, delta);
  const second = await read(peers[0]);
  assert.equal(second.previous_response_id, "resp_one");
  assert.deepEqual(second.input, delta.input);
  assert.equal(peers.length, 1);
  assert.equal(frames.length, 2);
  send(peers[0], { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_a" } });
  assert.equal((await read(client)).item.id, "msg_a");
  send(peers[0], { type: "response.output_text.delta", output_index: 0, item_id: "msg_b", delta: "PRIVATE" });
  assert.equal((await read(client)).item_id, "msg_a");
  send(peers[0], completed("resp_two"));
  assert.equal((await read(client)).response.id, "resp_two");

  const [a, b] = done();
  assert.equal(done().length, 2);
  assert.equal(a.websocket.connection_id, b.websocket.connection_id);
  assert.equal(a.websocket.mode, "full");
  assert.equal(b.websocket.mode, "delta");
  assert.equal(b.websocket.reused, true);
  assert.equal(b.request_diagnostics.issue_count, 0);
  assert.equal(b.request.forwarded_body_bytes, Buffer.byteLength(JSON.stringify(second)));
  assert.equal(b.response.usage.cached_input_tokens, 2000);
  assert.ok(b.response.first_text_ms !== null);
  assert.equal(normalizeRecord(b).transport, "websocket");
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE|data:image/);
});

test("independent connections never share continuation IDs; reconnect starts full", async t => {
  const { connect, peers, frames } = await setup(t);
  const a = await connect(), b = await connect();
  send(a, request);
  await read(peers[0]);
  send(peers[0], completed("resp_a"));
  await read(a);
  send(b, { ...request, previous_response_id: "resp_a" });
  assert.equal((await read(b)).error.code, "previous_response_not_found");
  const newClient = await connect();
  send(newClient, request);
  assert.equal((await read(peers[2])).previous_response_id, undefined);
  send(peers[2], completed("resp_b"));
  assert.equal((await read(newClient)).response.id, "resp_b");
  assert.equal(frames.length, 2);
});

test("non-GPT models, pruning and unavailable upstream upgrade return 426, leaving HTTP usable", async t => {
  for (const [hint, env] of [["claude-opus-5.5", {}], ["gemini-3", {}],
    [model, { COPILOT_OMIT_PREVIOUS_TURN_IMAGES: "true" }], [model, {}]]) {
    let attempts = 0;
    const { url } = await setup(t, env, async () => { attempts++; throw new Error("unavailable"); });
    const client = new WebSocket(url, { headers: { "x-codex-turn-metadata": JSON.stringify({ model: hint }) } });
    const [err] = await once(client, "error");
    assert.match(err.message, /426/);
    assert.equal(attempts, hint === model && !env.COPILOT_OMIT_PREVIOUS_TURN_IMAGES ? 1 : 0);
    const response = await fetch(url.replace("ws:", "http:"), { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ model, input: "ping" }) });
    assert.equal(response.status, 200);
    await response.text();
  }
});

test("terminal errors pass through without replay and transport interruption never becomes success", async t => {
  const { connect, peers, frames, done, records } = await setup(t);
  const client = await connect();
  send(client, request);
  await read(peers[0]);
  const error = { type: "error", status: 429, error: { code: "rate_limit", message: "PRIVATE" } };
  send(peers[0], error);
  assert.deepEqual(await read(client), error);
  assert.equal(done()[0].response.error.code, "rate_limit");
  assert.equal(done()[0].outcome, "http_error");
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
  send(client, request);
  await read(peers[0]);
  send(peers[0], { type: "response.created", response: { id: "partial" } });
  await read(client);
  const closed = once(client, "close");
  peers[0].terminate();
  assert.equal((await closed)[0], 1011);
  assert.equal(done()[1].outcome, "transport_error");
  assert.equal(frames.length, 2);
  const record = await closedRecord(t, records, done()[1]);
  assert.equal(record.trigger, "upstream_close");
  assert.equal(record.upstream.code, 1006);
  assert.equal(record.client.code, 1011);
  assert.equal(record.requests_sent, 2);
  assert.equal(record.active_request_id, done()[1].request_id);
  for (const ms of [record.last_send_ago_ms, record.last_receive_ago_ms]) {
    assert.ok(Number.isInteger(ms) && ms >= 0 && ms <= record.duration_ms);
  }
});

test("idle upstream close reports both close codes without recording free-form reasons or failing a completed request", async t => {
  const { connect, peers, done, records } = await setup(t);
  const client = await connect();
  send(client, request);
  await read(peers[0]);
  send(peers[0], completed("resp_a"));
  await read(client);
  const closed = once(client, "close");
  peers[0].close(1001, "Idle timeout: PRIVATE");
  await closed;
  const record = await closedRecord(t, records, done()[0]);
  assert.equal(record.trigger, "upstream_close");
  assert.equal(record.active_request_id, null);
  assert.deepEqual(record.upstream, { code: 1001, reason: "idle" });
  assert.equal(record.client.code, 1000);
  assert.deepEqual(done().map(r => r.outcome), ["completed"]);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});

test("upstream deadline and client cancellation release both ends and finish telemetry exactly once", async t => {
  const { connect, peers, done, records } = await setup(t, { UPSTREAM_HEADERS_TIMEOUT_MS: "120" });
  const stalled = await connect();
  const closed = once(stalled, "close");
  send(stalled, request);
  await read(peers[0]);
  assert.equal((await closed)[0], 1011);
  const cancelled = await connect();
  send(cancelled, request);
  await read(peers[1]);
  const peerClosed = once(peers[1], "close");
  cancelled.close(1000, "PRIVATE");
  await peerClosed;
  assert.deepEqual(done().map(d => d.outcome), ["transport_error", "client_disconnected"]);
  const timeout = await closedRecord(t, records, done()[0]);
  assert.equal(timeout.trigger, "upstream_headers_timeout");
  assert.equal(timeout.last_receive_ago_ms, null);
  const disconnect = await closedRecord(t, records, done()[1]);
  assert.equal(disconnect.trigger, "client_close");
  assert.deepEqual(disconnect.client, { code: 1000, reason: "other" });
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});
