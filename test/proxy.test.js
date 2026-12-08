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
  assert.equal(loggerErrors[0].message, "Proxy request failed after response started");
  assert.match(loggerErrors[0].meta.error, /other side closed/);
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
  assert.equal(loggerErrors[0].meta.error, "Body Timeout Error");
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

const bodyEncoders = {
  identity: (body) => body,
  gzip: zlib.gzipSync,
  deflate: zlib.deflateSync,
  br: zlib.brotliCompressSync,
  ...(zlib.zstdCompressSync ? { zstd: zlib.zstdCompressSync } : {})
};

// Use real HTTP on both sides so stale compression or content-length fails the test.
for (const route of ["/responses", "/responses/compact?api-version=test"]) {
  for (const [encoding, encode] of Object.entries(bodyEncoders)) {
    test(`image cap forwards valid ${encoding} ${route} requests without model routing`, { timeout: 10_000 }, async (t) => {
      const hits = [];
      const logs = [];
      const upstream = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        hits.push({ headers: req.headers, body: Buffer.concat(chunks), url: req.url });
        res.setHeader("content-type", "text/event-stream");
        res.end('data: {"type":"response.completed"}\n\n');
      });
      t.after(() => close(upstream));
      const upstreamAddr = await listen(upstream);
      const proxy = createTestProxy({
        config: { upstreamBaseUrl: `http://127.0.0.1:${upstreamAddr.port}/openai/v1` },
        logger: { info(meta, message) { logs.push({ meta, message }); }, error() {} }
      });
      t.after(() => close(proxy));
      const addr = await listen(proxy);
      const request = {
        model: "gpt-6-astra", stream: true,
        input: Array.from({ length: 51 }, (_, i) => ({
          type: "custom_tool_call_output", call_id: `call-${i}`,
          output: [{ type: "input_text", text: `screen-${i}` }, { type: "input_image", image_url: `image-${i}` }]
        }))
      };
      const body = encode(Buffer.from(JSON.stringify(request)));
      const response = await fetch(`http://127.0.0.1:${addr.port}/openai/v1${route}`, {
        method: "POST", body,
        headers: { "content-type": "application/json", "content-encoding": encoding, "content-md5": "stale", digest: "stale" }
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), 'data: {"type":"response.completed"}\n\n');
      assert.equal(hits.length, 1, "no retries");
      const hit = hits[0];
      assert.equal(hit.url, `/openai/v1${route}`);
      assert.equal(hit.headers["content-encoding"], undefined);
      assert.equal(hit.headers["content-md5"], undefined);
      assert.equal(hit.headers.digest, undefined);
      assert.equal(Number(hit.headers["content-length"]), hit.body.length);
      const sent = JSON.parse(hit.body);
      const images = sent.input.flatMap(i => i.output).filter(p => p.type === "input_image");
      assert.deepEqual(images.map(p => p.image_url), Array.from({ length: 40 }, (_, i) => `image-${i + 11}`));
      assert.deepEqual(sent.input.map(i => i.call_id), request.input.map(i => i.call_id));
      assert.deepEqual(sent.input.map(i => i.output[0]), request.input.map(i => i.output[0]));
      const applied = logs.find(l => l.message === "Request image budget applied");
      assert.equal(applied.meta.before, 51);
      assert.equal(applied.meta.after, 40);
      assert.equal(applied.meta.removed, 11);
      assert.ok(!JSON.stringify(logs).includes("image-0"), "logs contain counts, never image data");
    });
  }
}

for (const [encoding, encode] of Object.entries(bodyEncoders)) {
  test(`at-budget ${encoding} payload preserves exact bytes and encoding`, async (t) => {
    let captured;
    const proxy = createTestProxy({
      async requestImpl(url, options) {
        captured = options;
        return { statusCode: 200, headers: {}, body: null };
      }
    });
    t.after(() => close(proxy));
    const addr = await listen(proxy);
    const body = encode(Buffer.from(JSON.stringify({
      model: "m", input: [{ role: "user", content: Array.from({ length: 40 }, (_, i) => ({ type: "input_image", image_url: `i${i}` })) }]
    }, null, 2)));
    const response = await fetch(`http://127.0.0.1:${addr.port}/openai/v1/responses/compact`, {
      method: "POST", headers: { "content-type": "application/json", "content-encoding": encoding }, body
    });
    await response.text();
    assert.equal(response.status, 200);
    assert.deepEqual(captured.body, body);
    assert.equal(captured.headers["content-encoding"], encoding);
  });
}

test("disabled budget and other endpoints keep over-budget bodies unchanged", async (t) => {
  for (const [maxRequestImages, route] of [[0, "/responses"], [0, "/responses/compact"], [40, "/other"]]) {
    let captured;
    const proxy = createTestProxy({
      config: { maxRequestImages },
      async requestImpl(url, options) {
        const chunks = [];
        for await (const chunk of options.body) chunks.push(chunk);
        captured = Buffer.concat(chunks);
        return { statusCode: 200, headers: {}, body: null };
      }
    });
    t.after(() => close(proxy));
    const addr = await listen(proxy);
    const body = Buffer.from(JSON.stringify({ input: [{ content: Array.from({ length: 51 }, () => ({ type: "input_image", image_url: "i" })) }] }));
    const response = await fetch(`http://127.0.0.1:${addr.port}/openai/v1${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body
    });
    await response.text();
    assert.deepEqual(captured, body);
  }
});
