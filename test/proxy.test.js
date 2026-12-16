import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxyServer, extractModel } from "../src/proxy.js";
import { ModelRouteTable } from "../src/routes.js";
import { CredentialUnavailableError } from "../src/auth.js";

function listen(server, host = "127.0.0.1") {
  return new Promise((resolve) => {
    server.listen(0, host, () => {
      const address = server.address();
      resolve(address);
    });
  });
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeAllConnections();
  });
}

function requestAndCaptureClose(url, onData = () => {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      let aborted = false;
      let ended = false;
      let error = null;

      res.on("data", (chunk) => {
        chunks.push(Buffer.from(chunk));
        onData();
      });

      res.on("aborted", () => {
        aborted = true;
      });

      res.on("end", () => {
        ended = true;
      });
      res.on("error", (responseError) => {
        error = responseError;
      });
      res.on("close", () => {
        resolve({
          statusCode: res.statusCode,
          body: Buffer.concat(chunks).toString("utf8"),
          aborted,
          ended,
          error,
          complete: res.complete
        });
      });
    });

    req.on("error", reject);
  });
}

function createTestProxy({ config = {}, ...options } = {}) {
  return createProxyServer({
    config: {
      upstreamBaseUrl: "http://127.0.0.1:1/openai/v1",
      upstreamHeadersTimeoutMs: 5_000,
      upstreamBodyTimeoutMs: 5_000,
      ...config
    },
    tokenManager: {
      async getAccessToken() {
        return "token";
      },
      async checkReady() {
        return { ok: true };
      }
    },
    logger: { info() {}, error() {} },
    ...options
  });
}

test("proxy forwards request with bearer token and strips api-key", async () => {
  let captured = null;

  const upstream = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
    }

    captured = {
      url: req.url,
      authorization: req.headers.authorization,
      apiKey: req.headers["api-key"],
      body
    };

    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });

  const upstreamAddr = await listen(upstream);

  const proxy = createProxyServer({
    config: {
      upstreamBaseUrl: `http://127.0.0.1:${upstreamAddr.port}/openai/v1`,
      upstreamHeadersTimeoutMs: 5_000,
      upstreamBodyTimeoutMs: 5_000
    },
    tokenManager: {
      async getAccessToken() {
        return "token-from-proxy";
      },
      async checkReady() {
        return { ok: true };
      }
    },
    logger: { info() {}, error() {} }
  });

  const proxyAddr = await listen(proxy);

  const response = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer user-token",
      "api-key": "secret"
    },
    body: JSON.stringify({ model: "gpt-5.4", input: "ping" })
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });

  assert.equal(captured.url, "/openai/v1/responses");
  assert.equal(captured.authorization, "Bearer token-from-proxy");
  assert.equal(captured.apiKey, undefined);
  assert.match(captured.body, /\"model\":\"gpt-5.4\"/);

  await close(proxy);
  await close(upstream);
});

test("readiness endpoints return expected statuses", async () => {
  const proxy = createProxyServer({
    config: {
      upstreamBaseUrl: "http://127.0.0.1:1/openai/v1",
      upstreamHeadersTimeoutMs: 5_000,
      upstreamBodyTimeoutMs: 5_000
    },
    tokenManager: {
      async getAccessToken() {
        return "token";
      },
      async checkReady() {
        return { ok: true, hasToken: true };
      }
    },
    logger: { info() {}, error() {} }
  });

  const proxyAddr = await listen(proxy);

  const health = await fetch(`http://127.0.0.1:${proxyAddr.port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const ready = await fetch(`http://127.0.0.1:${proxyAddr.port}/readyz`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ok: true, hasToken: true });

  const miss = await fetch(`http://127.0.0.1:${proxyAddr.port}/unknown`);
  assert.equal(miss.status, 404);

  await close(proxy);
});

test("upstream disconnect aborts the downstream HTTP response instead of completing it", { timeout: 10_000 }, async (t) => {
  const loggerErrors = [];
  const firstEvent = 'event: response.output_text.delta\ndata: {"delta":"partial response"}\n\n';
  let upstreamResponse;

  const upstream = http.createServer((req, res) => {
    upstreamResponse = res;
    res.setHeader("content-type", "text/event-stream");
    res.write(firstEvent);
  });
  t.after(() => close(upstream));
  const upstreamAddr = await listen(upstream);

  const proxy = createTestProxy({
    config: {
      upstreamBaseUrl: `http://127.0.0.1:${upstreamAddr.port}/openai/v1`
    },
    logger: {
      info() {},
      error(meta, message) {
        loggerErrors.push({ meta, message });
      }
    }
  });
  t.after(() => close(proxy));
  const proxyAddr = await listen(proxy);

  const partial = await requestAndCaptureClose(
    `http://127.0.0.1:${proxyAddr.port}/openai/v1/responses`,
    () => upstreamResponse.destroy()
  );
  assert.equal(partial.statusCode, 200);
  assert.equal(partial.body, firstEvent);
  assert.equal(partial.complete, false);
  assert.equal(partial.aborted, true);
  assert.equal(partial.ended, false);
  assert.equal(partial.error?.code, "ECONNRESET");

  const health = await fetch(`http://127.0.0.1:${proxyAddr.port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  assert.equal(loggerErrors.length, 1);
  assert.equal(loggerErrors[0].meta.event, "request.completed");
  assert.equal(loggerErrors[0].meta.outcome, "transport_error");
  assert.equal(loggerErrors[0].meta.transport_error.code, "UND_ERR_SOCKET");
  assert.equal(loggerErrors[0].meta.usage_available, false);
});

test("upstream body timeout rejects a fetch stream reader", { timeout: 10_000 }, async (t) => {
  const firstEvent = 'data: {"type":"response.in_progress"}\n\n';
  const loggerErrors = [];
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(firstEvent);
  });
  t.after(() => close(upstream));
  const upstreamAddr = await listen(upstream);

  const proxy = createTestProxy({
    config: {
      upstreamBaseUrl: `http://127.0.0.1:${upstreamAddr.port}/openai/v1`,
      upstreamBodyTimeoutMs: 100
    },
    logger: {
      info() {},
      error(meta, message) {
        loggerErrors.push({ meta, message });
      }
    }
  });
  t.after(() => close(proxy));
  const proxyAddr = await listen(proxy);

  const response = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses`);
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  assert.equal(new TextDecoder().decode(first.value), firstEvent);
  await assert.rejects(reader.read(), { name: "TypeError", message: "terminated" });
  assert.equal(loggerErrors.length, 1);
  assert.equal(loggerErrors[0].meta.transport_error.code, "UND_ERR_BODY_TIMEOUT");
});

for (const failureStage of ["request", "body-before-first-chunk"]) {
  test(`upstream ${failureStage} failure returns a complete 502 JSON response`, { timeout: 10_000 }, async (t) => {
    const loggerErrors = [];
    const proxy = createTestProxy({
      logger: {
        info() {},
        error(meta, message) {
          loggerErrors.push({ meta, message });
        }
      },
      async requestImpl() {
        if (failureStage === "request") {
          throw new Error("upstream unavailable");
        }
        return {
          statusCode: 200,
          headers: {
            "content-type": "text/event-stream",
            "content-length": "9999",
            "content-encoding": "gzip"
          },
          body: (async function* () {
            throw new Error("upstream unavailable");
          })()
        };
      }
    });
    t.after(() => close(proxy));
    const proxyAddr = await listen(proxy);

    const response = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses`);
    assert.equal(response.status, 502);
    assert.ok(response.headers.get("x-codexproxy-request-id"));
    assert.equal(response.headers.get("content-type"), "application/json");
    assert.equal(response.headers.get("content-encoding"), null);
    assert.deepEqual(await response.json(), {
      error: "proxy_error",
      message: "upstream unavailable"
    });
    assert.equal(loggerErrors.length, 1);
  });
}

test("credential failure remains a complete 503 JSON response", async (t) => {
  const proxy = createTestProxy({
    tokenManager: {
      async getAccessToken() {
        throw new CredentialUnavailableError("credential unavailable");
      }
    }
  });
  t.after(() => close(proxy));
  const proxyAddr = await listen(proxy);
  const response = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "credential_unavailable",
    message: "credential unavailable"
  });
});

test("complete upstream HTTP errors preserve status, headers and body", async (t) => {
  const body = JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Try later" } });
  const proxy = createTestProxy({
    async requestImpl() {
      return {
        statusCode: 429,
        headers: { "content-type": "application/json", "retry-after": "5" },
        body: (async function* () {
          yield body;
        })()
      };
    }
  });
  t.after(() => close(proxy));
  const proxyAddr = await listen(proxy);
  const response = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses`);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("retry-after"), "5");
  assert.equal(await response.text(), body);
});

for (const eventType of ["response.completed", "response.failed"]) {
  test(`complete SSE ${eventType} events pass through unchanged`, async (t) => {
    const body = `event: ${eventType}\ndata: ${JSON.stringify({ type: eventType })}\n\n`;
    const proxy = createTestProxy({
      async requestImpl() {
        return {
          statusCode: 200,
          headers: { "content-type": "text/event-stream" },
          body: (async function* () {
            yield body;
          })()
        };
      }
    });
    t.after(() => close(proxy));
    const proxyAddr = await listen(proxy);
    const response = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
  });
}

test("model routes send matching models to their upstream and everything else to the default", async (t) => {
  const hits = [];
  function recordingUpstream(name) {
    return http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      hits.push({
        name,
        url: req.url,
        method: req.method,
        contentLength: req.headers["content-length"],
        body: Buffer.concat(chunks)
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ upstream: name }));
    });
  }

  const defaultUpstream = recordingUpstream("default");
  const routedUpstream = recordingUpstream("routed");
  t.after(() => close(defaultUpstream));
  t.after(() => close(routedUpstream));
  const defaultAddr = await listen(defaultUpstream);
  const routedAddr = await listen(routedUpstream);

  const routesDir = fs.mkdtempSync(path.join(os.tmpdir(), "codexproxy-proxy-routes-"));
  t.after(() => fs.rmSync(routesDir, { recursive: true, force: true }));
  const routesFile = path.join(routesDir, "model-routes.json");
  fs.writeFileSync(
    routesFile,
    JSON.stringify({
      routes: [{ models: ["gpt-6.2-sol", "gpt-6.2-astra"], baseUrl: `http://127.0.0.1:${routedAddr.port}` }]
    })
  );
  const routeTable = new ModelRouteTable({ filePath: routesFile, logger: { info() {}, error() {} } }).init();

  const proxy = createTestProxy({
    config: {
      upstreamBaseUrl: `http://127.0.0.1:${defaultAddr.port}/openai/v1`
    },
    routeTable
  });
  t.after(() => close(proxy));
  const proxyAddr = await listen(proxy);
  const base = `http://127.0.0.1:${proxyAddr.port}/openai/v1`;

  async function post(body, headers = {}) {
    const response = await fetch(`${base}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body
    });
    return (await response.json()).upstream;
  }

  const solBody = JSON.stringify({ model: "gpt-6.2-sol", input: "ping" });
  assert.equal(await post(solBody), "routed");
  assert.equal(await post(JSON.stringify({ model: "GPT-6.2-Astra", input: "ping" })), "routed");
  assert.equal(await post(JSON.stringify({ model: "gpt-6-astra", input: "ping" })), "default");
  assert.equal(await post("not json"), "default");

  const gzipped = zlib.gzipSync(Buffer.from(solBody));
  assert.equal(await post(gzipped, { "content-encoding": "gzip" }), "routed");

  const models = await fetch(`${base}/models`);
  assert.equal((await models.json()).upstream, "default");

  assert.equal(hits[0].url, "/openai/v1/responses");
  assert.equal(hits[0].body.toString("utf8"), solBody);
  assert.equal(hits[0].contentLength, String(Buffer.byteLength(solBody)));
  assert.deepEqual(hits[4].body, gzipped);
  assert.equal(hits[5].method, "GET");
  assert.equal(hits[5].url, "/openai/v1/models");

  const tmp = `${routesFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ routes: [] }));
  fs.renameSync(tmp, routesFile);
  assert.equal(await post(solBody), "default", "routes file edits apply without restarting the proxy");
});

test("extractModel tolerates non-JSON and unsupported encodings", () => {
  assert.equal(extractModel(Buffer.from('{"model":"m"}')), "m");
  assert.equal(extractModel(Buffer.from('{"model":1}')), null);
  assert.equal(extractModel(Buffer.from("garbage")), null);
  assert.equal(extractModel(Buffer.from('{"model":"m"}'), "unknown-encoding"), null);
  assert.equal(extractModel(Buffer.from("not gzip"), "gzip"), null);
});
test("GitHub Copilot provider maps Codex routes to the Responses bridge and uses its local API key", async (t) => {
  const captured = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    captured.push({
      url: req.url,
      authorization: req.headers.authorization,
      apiKey: req.headers["api-key"],
      headers: req.headers,
      body: Buffer.concat(chunks).toString()
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamAddr = await listen(upstream);
  const logs = [];
  const proxy = createProxyServer({
    config: {
      upstreamProvider: "github-copilot",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamAddr.port}/v1`,
      copilotProxyApiKey: "local-bridge-key",
      stickyHighModels: ["gpt-6-astra"],
      stickyHighMaxBodyBytes: 1024,
      upstreamHeadersTimeoutMs: 5_000,
      upstreamBodyTimeoutMs: 5_000
    },
    tokenManager: null,
    routeTable: { current() { assert.fail("Copilot must not consult Azure routes"); } },
    logger: { info(meta) { logs.push(meta); }, error(meta) { logs.push(meta); } }
  });
  const proxyAddr = await listen(proxy);
  t.after(async () => {
    await close(proxy);
    await close(upstream);
  });

  const ready = await fetch(`http://127.0.0.1:${proxyAddr.port}/readyz`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ok: true, provider: "github-copilot", statusCode: 200 });

  const response = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses?trace=1`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "client-token", "api-key": "client-key" },
    body: JSON.stringify({ model: "gpt-6-astra", input: "ping", reasoning: { effort: "medium" } })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });

  assert.deepEqual(captured.map(({ url }) => url), ["/v1/models", "/v1/responses?trace=1"]);
  assert.deepEqual(captured.map(({ authorization, apiKey }) => ({ authorization, apiKey })), [
    { authorization: "Bearer local-bridge-key", apiKey: undefined },
    { authorization: "Bearer local-bridge-key", apiKey: undefined }
  ]);
  assert.equal(JSON.parse(captured[1].body).reasoning.effort, "high");
  assert.equal(Number(captured[1].headers["content-length"]), Buffer.byteLength(captured[1].body));
  const completed = logs.findLast(record => record.event === "request.completed");
  assert.equal(completed.provider, "github-copilot");
  assert.equal(completed.request.reasoning_effort, "high");
});

test("GitHub Copilot readiness reports an unavailable or unauthorized bridge", async (t) => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
  });
  const upstreamAddr = await listen(upstream);
  const proxy = createProxyServer({
    config: {
      upstreamProvider: "github-copilot",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamAddr.port}/v1`,
      copilotProxyApiKey: "",
      upstreamHeadersTimeoutMs: 5_000,
      upstreamBodyTimeoutMs: 5_000
    },
    tokenManager: null,
    logger: { info() {}, error() {} }
  });
  const proxyAddr = await listen(proxy);
  t.after(async () => {
    await close(proxy);
    await close(upstream);
  });

  const ready = await fetch(`http://127.0.0.1:${proxyAddr.port}/readyz`);
  assert.equal(ready.status, 503);
  assert.deepEqual(await ready.json(), { ok: false, provider: "github-copilot", statusCode: 401 });
});

test("GitHub Copilot readiness returns 503 when the bridge cannot be reached", async (t) => {
  const errors = [];
  const proxy = createProxyServer({
    config: {
      upstreamProvider: "github-copilot",
      upstreamBaseUrl: "http://127.0.0.1:1/v1",
      copilotProxyApiKey: "local-bridge-key",
      upstreamHeadersTimeoutMs: 100,
      upstreamBodyTimeoutMs: 100
    },
    tokenManager: null,
    logger: { info() {}, error(meta) { errors.push(meta); } }
  });
  const proxyAddr = await listen(proxy);
  t.after(() => close(proxy));

  const ready = await fetch(`http://127.0.0.1:${proxyAddr.port}/readyz`);
  assert.equal(ready.status, 503);
  assert.deepEqual(await ready.json(), { ok: false, provider: "github-copilot", error: "upstream_unavailable" });
  assert.equal(errors[0].provider, "github-copilot");
});

test("Responses SSE reconciles message IDs without changing text or corrupting compressed bodies", async t => {
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "original-message-id" } },
    { type: "response.output_text.delta", output_index: 0, item_id: "delta-id", delta: "一次回复" },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "done-id", content: [{ type: "output_text", text: "一次回复" }] } }
  ];
  const raw = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
  const upstream = http.createServer((req, res) => {
    const compressed = req.url.includes("compressed");
    const body = compressed ? zlib.gzipSync(raw) : Buffer.from(raw);
    res.setHeader("content-type", "text/event-stream");
    res.setHeader("content-length", body.length);
    if (compressed) res.setHeader("content-encoding", "gzip");
    res.end(body);
  });
  const upstreamAddr = await listen(upstream);
  const proxy = createProxyServer({
    config: { upstreamBaseUrl: `http://127.0.0.1:${upstreamAddr.port}/openai/v1`, upstreamHeadersTimeoutMs: 5_000, upstreamBodyTimeoutMs: 5_000 },
    tokenManager: { async getAccessToken() { return "token"; } },
    logger: { info() {}, error() {} }
  });
  const proxyAddr = await listen(proxy);
  t.after(async () => { await close(proxy); await close(upstream); });

  const response = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-length"), null);
  const received = (await response.text()).trim().split("\n\n").map(frame => JSON.parse(frame.slice(6)));
  const expected = structuredClone(events);
  expected[1].item_id = expected[0].item.id;
  expected[2].item.id = expected[0].item.id;
  assert.deepEqual(received, expected);

  const compressed = await fetch(`http://127.0.0.1:${proxyAddr.port}/openai/v1/responses?compressed`);
  assert.equal(compressed.headers.get("content-encoding"), "gzip");
  assert.equal(await compressed.text(), raw);
});
