import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { createMessageIdNormalizer } from "./response-stream.js";
import { createTelemetry } from "./telemetry.js";

const endpoint = "/openai/v1/responses";
const terminal = new Set(["response.completed", "response.failed", "response.incomplete", "response.cancelled", "error"]);
const supports = model => typeof model === "string" && /^gpt-(?!image-)/.test(model);

// Close reasons are peer-controlled and can contain request data. Only log categories.
function closeReason(reason) {
  if (!reason?.length) return null;
  const text = reason.toString();
  if (/idle|inactiv/i.test(text)) return "idle";
  if (/timeout|timed out/i.test(text)) return "timeout";
  if (/connection limit|max(?:imum)? (?:duration|age|lifetime)/i.test(text)) return "connection_limit";
  if (/shutdown|going away|restart/i.test(text)) return "shutdown";
  return "other";
}

export function attachCopilotWebSocket(server, options) {
  const { config, copilotClient, logger } = options;
  const enabled = config.upstreamProvider === "github-copilot" && config.copilotTransport === "direct"
    && !config.copilotOmitPreviousTurnImages && copilotClient?.openWebSocket;
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: config.stickyHighMaxBodyBytes ?? 0 });
  const sockets = new Set();
  // http.Server.close() alone does not close upgraded connections.
  server.closeWebSockets = () => {
    for (const socket of sockets) socket.destroy();
  };
  server.on("upgrade", async (req, socket, head) => {
    const reject = reason => {
      if (socket.destroyed) return;
      // Codex retries over HTTP with full context on a rejected upgrade.
      logger.info?.({ event: "websocket.fallback", reason }, "websocket.fallback");
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    };
    socket.on("error", () => socket.destroy());
    if (req.method !== "GET" || req.url?.split("?")[0] !== endpoint ||
        req.headers.upgrade?.toLowerCase() !== "websocket" || req.headers.origin !== undefined) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (!enabled) return reject("http_only");
    let model;
    try { model = JSON.parse(req.headers["x-codex-turn-metadata"] ?? "{}")?.model; } catch { /* optional hint */ }
    if (model && !supports(model)) return reject("unsupported_model");

    const controller = new AbortController();
    let upstream;
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      controller.abort();
      upstream?.terminate();
    });
    try {
      // Don't accept the upgrade until Copilot has accepted its own handshake.
      // There is no safe HTTP replay once any inference frame has been sent.
      upstream = await copilotClient.openWebSocket(controller.signal);
      if (upstream.readyState !== WebSocket.OPEN) await once(upstream, "open");
      if (socket.destroyed) return upstream.terminate();
      wss.handleUpgrade(req, socket, head, client => relay(req, client, upstream, options));
    } catch {
      upstream?.terminate();
      reject("upstream_unavailable");
    }
  });
}

function relay(req, client, upstream, { config, logger, prepare }) {
  const connectionId = randomUUID();
  let model, previousId, active, timer, normalize;
  let sent = 0;
  const opened = performance.now();
  let lastSend, lastReceive, closing;

  // Save the first observed cause before teardown of one socket closes the other.
  function closingFrom(trigger) {
    if (closing) return;
    const now = performance.now();
    closing = {
      trigger, duration_ms: Math.round(now - opened), requests_sent: sent,
      active_request_id: active?.requestId ?? null,
      last_send_ago_ms: lastSend == null ? null : Math.round(now - lastSend),
      last_receive_ago_ms: lastReceive == null ? null : Math.round(now - lastReceive)
    };
  }

  for (const [side, socket] of [["client", client], ["upstream", upstream]]) {
    socket.once("close", (code, reason) => {
      closingFrom(side + "_close");
      closing[side] = { code, reason: closeReason(reason) };
      if (!closing.client || !closing.upstream) return;
      try {
        logger.info?.({ event: "websocket.closed", websocket: { connection_id: connectionId }, ...closing },
          "websocket.closed");
      } catch { /* Diagnostics must not interfere with connection cleanup. */ }
    });
  }

  function finish(outcome, error) {
    clearTimeout(timer);
    active?.finish(outcome, error);
    active = undefined;
  }
  function fail(trigger, error) {
    closingFrom(trigger);
    finish("transport_error", error);
    // Reconnection must start with a full request, never a detached delta.
    if (client.readyState === WebSocket.OPEN) client.close(1011, "Upstream disconnected");
    upstream.terminate();
  }
  function deadline(ms, trigger) {
    clearTimeout(timer);
    timer = setTimeout(() => fail(trigger, new Error("WebSocket timeout")), ms);
    timer.unref();
  }
  function reject(status, code, message) {
    closingFrom(code);
    active?.localStatus(status);
    finish("request_error");
    if (client.readyState !== WebSocket.OPEN) return;
    client.send(JSON.stringify({ type: "error", status, error: { code, type: "invalid_request_error", message } }));
    client.close(1008, code);
  }

  client.on("error", () => {
    closingFrom("client_error");
    client.terminate();
  });
  client.on("close", () => {
    finish("client_disconnected");
    upstream.terminate();
  });
  upstream.on("error", error => fail("upstream_error", error));
  upstream.on("close", () => {
    if (active) fail("upstream_close");
    else if (client.readyState === WebSocket.OPEN) client.close(1000);
  });

  client.on("message", async (data, binary) => {
    if (client.readyState !== WebSocket.OPEN) return;
    if (active) return reject(409, "request_in_progress", "Only one response can be active on a connection.");
    let body;
    try { if (!binary) body = JSON.parse(data.toString()); } catch { /* rejected below */ }
    if (body?.type !== "response.create") return reject(400, "invalid_request", "Expected a response.create JSON message.");
    if (!supports(body.model) || (model && body.model !== model)) {
      return reject(426, "unsupported_model", "Use HTTP or a separate GPT connection for this model.");
    }
    model = body.model;
    if (body.generate === false) {
      // Codex prewarms with no input. CAPI rejects this frame. An empty ID
      // acknowledges setup without creating a continuation or billable turn.
      if (sent || body.previous_response_id || !Array.isArray(body.input) || body.input.length) {
        return reject(400, "invalid_prewarm", "Only an empty initial prewarm is supported.");
      }
      client.send(JSON.stringify({ type: "response.completed", sequence_number: 0,
        response: { id: "", object: "response", status: "completed", output: [] } }));
      return;
    }

    // A logical Responses POST per inference, not one usage record per upgrade.
    const telemetry = active = createTelemetry({ method: "POST", url: endpoint, headers: req.headers }, logger, {
      provider: "github-copilot", transport: "websocket",
      websocket: { connection_id: connectionId, reused: sent > 0, mode: body.previous_response_id ? "delta" : "full" }
    });
    try {
      telemetry.requestPayload(body, data.length, data);
      if (body.previous_response_id != null && (!previousId || body.previous_response_id !== previousId)) {
        return reject(400, "previous_response_not_found", "Reconnect with the complete conversation.");
      }
      const changes = [];
      const { payload } = await prepare(body, changes);
      if (active !== telemetry || client.readyState !== WebSocket.OPEN) return;
      delete payload.stream;
      delete payload.client_metadata;
      payload.store = false;
      payload.initiator = typeof payload.input === "string" || payload.input?.at?.(-1)?.role === "user" ? "user" : "agent";
      const frame = JSON.stringify(payload);
      telemetry.forwardedPayload(payload, Buffer.byteLength(frame), frame);
      telemetry.prepared(changes);
      normalize = createMessageIdNormalizer();
      previousId = undefined;
      sent++;
      telemetry.stage("upstream_headers");
      deadline(config.upstreamHeadersTimeoutMs, "upstream_headers_timeout");
      lastSend = performance.now();
      upstream.send(frame, error => { if (error) fail("upstream_send_error", error); });
    } catch (error) {
      if (error.statusCode === 400) return reject(400, "invalid_request", error.message);
      fail("request_error", error);
    }
  });

  upstream.on("message", data => {
    lastReceive = performance.now();
    if (!active || client.readyState !== WebSocket.OPEN) return;
    try {
      const event = JSON.parse(data.toString());
      active.stage("response_stream");
      active.frame(event, data.length);
      const changed = normalize(event);
      // ws delivers text frames as Buffers, so explicitly forward text.
      client.send(changed ? JSON.stringify(event) : data, { binary: false }, error => {
        if (error) fail("client_send_error", error);
        else if (!client.bufferedAmount) upstream.resume();
      });
      if (client.bufferedAmount) upstream.pause();
      if (terminal.has(event.type)) {
        if (event.type === "response.completed") previousId = event.response?.id;
        finish();
      } else {
        deadline(config.upstreamBodyTimeoutMs, "upstream_body_timeout");
      }
    } catch (error) {
      fail("response_error", error);
    }
  });
}
