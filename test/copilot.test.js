import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { mkdtemp, readFile, rm, stat, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { request } from "undici";
import { CopilotTokenManager, loginCopilot, saveCopilotCredential, readCopilotCredential } from "../src/copilot-auth.js";
import { adaptCopilotResponses, createCopilotClient, createResponsesParser, omitPreviousTurnImages } from "../src/copilot.js";
import { createImageCompressor } from "../src/copilot-images.js";
import { loadConfig } from "../src/config.js";
import { createProxyServer } from "../src/proxy.js";
import { inspectRequest } from "../src/request-diagnostics.js";
import { adaptClaudeRequest, claudeResponse } from "../src/claude.js";

const quiet = { info() {}, error() {} };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
async function credential(t) {
  const dir = await mkdtemp(join(tmpdir(), "codexproxy-test-"));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, "credentials", "github_token");
  await saveCopilotCredential(path, "PRIVATE_GITHUB_TOKEN");
  return path;
}

test("native configuration is explicit and bridge deployments keep their defaults", () => {
  const config = loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct" });
  assert.equal(config.copilotTransport, "direct");
  assert.equal(config.copilotAccountType, "individual");
  assert.equal(config.upstreamBaseUrl, "https://api.githubcopilot.com");
  assert.equal(loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct",
    COPILOT_ACCOUNT_TYPE: "enterprise", COPILOT_PROXY_BASE_URL: "" }).upstreamBaseUrl, "https://api.enterprise.githubcopilot.com");
  assert.equal(loadConfig({}).copilotTransport, "bridge");
  assert.throws(() => loadConfig({ COPILOT_TRANSPORT: "unknown" }), /COPILOT_TRANSPORT/);
  assert.throws(() => loadConfig({ COPILOT_ACCOUNT_TYPE: "arbitrary-host" }), /COPILOT_ACCOUNT_TYPE/);
});

test("credential writes are private and atomic and broad permissions are rejected", async t => {
  const path = await credential(t);
  assert.equal(await readFile(path, "utf8"), "PRIVATE_GITHUB_TOKEN");
  assert.equal(await readCopilotCredential(path), "PRIVATE_GITHUB_TOKEN");
  await saveCopilotCredential(path, "NEW_PRIVATE_TOKEN");
  assert.equal(await readCopilotCredential(path), "NEW_PRIVATE_TOKEN");
  if (process.platform !== "win32") {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await chmod(path, 0o644);
    await assert.rejects(readCopilotCredential(path), /private regular file/);
  }
});

test("token renewals coalesce and refresh a rejected token only once", async t => {
  const path = await credential(t);
  let now = 1000, calls = 0;
  const records = [];
  const manager = new CopilotTokenManager({
    tokenFile: path, now: () => now,
    logger: { info(record) { records.push(record); }, error(record) { records.push(record); } },
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://api.github.com/copilot_internal/v2/token");
      assert.equal(options.headers.authorization, "token PRIVATE_GITHUB_TOKEN");
      calls++;
      return json({ token: `PRIVATE_COPILOT_${calls}`, expires_at: (now + 120_000) / 1000 });
    }
  });
  const tokens = await Promise.all(Array.from({ length: 8 }, () => manager.getAccessToken()));
  assert.equal(calls, 1);
  assert.equal(new Set(tokens).size, 1);
  await Promise.all(Array.from({ length: 8 }, () => manager.getAccessToken({ staleToken: tokens[0] })));
  assert.equal(calls, 2);
  await manager.getAccessToken({ staleToken: tokens[0] });
  assert.equal(calls, 2);
  now += 90_000;
  await manager.getAccessToken();
  assert.equal(calls, 3);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});

test("authentication failures are explicit, do not log response bodies, and recover on next request", async t => {
  const path = await credential(t);
  const records = [];
  let fail = true;
  const manager = new CopilotTokenManager({ tokenFile: path,
    logger: { info(record) { records.push(record); }, error(record) { records.push(record); } },
    fetchImpl: async () => fail ? json({ message: "PRIVATE TOKEN" }, 403)
      : json({ token: "PRIVATE_COPILOT", expires_at: Date.now() / 1000 + 120 })
  });
  await assert.rejects(manager.getAccessToken(), /Copilot login unavailable/);
  fail = false;
  assert.equal(await manager.getAccessToken(), "PRIVATE_COPILOT");
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});

test("device login respects pending, slow_down, expiry, and never prints access tokens", async t => {
  const path = await credential(t);
  let now = 0, calls = 0;
  const messages = [], delays = [];
  await loginCopilot({
    tokenFile: path, now: () => now, announce: value => messages.push(value),
    wait: async ms => { delays.push(ms); now += ms; },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return json({ device_code: "PRIVATE_DEVICE", user_code: "USER-CODE",
        verification_uri: "https://github.com/login/device", expires_in: 60, interval: 1 });
      if (calls === 2) return json({ error: "authorization_pending" });
      if (calls === 3) return json({ error: "slow_down" });
      return json({ access_token: "PRIVATE_NEW_TOKEN" });
    }
  });
  assert.deepEqual(delays, [1000, 1000, 6000]);
  assert.equal(await readCopilotCredential(path), "PRIVATE_NEW_TOKEN");
  assert.doesNotMatch(messages.join("\n"), /PRIVATE/);

  now = 0;
  calls = 0;
  await assert.rejects(loginCopilot({
    tokenFile: path, now: () => now, announce() {},
    wait: async ms => { now += ms; },
    fetchImpl: async () => ++calls === 1 ? json({ device_code: "PRIVATE_DEVICE", user_code: "CODE",
      verification_uri: "https://github.com/login/device", expires_in: 2, interval: 1 })
      : json({ error: "authorization_pending" })
  }), /expired/);
});

test("Astra adaptation is surgical and never strips encrypted history or tool results", () => {
  const payload = { model: "gpt-6-astra", service_tier: "fast", temperature: 1, top_p: 1,
    top_logprobs: 4, include: ["reasoning.encrypted_content", "message.output_text.logprobs"],
    reasoning: { effort: "xhigh", summary: "auto" },
    input: [{ type: "reasoning", encrypted_content: "PRIVATE_REASONING" },
      { type: "custom_tool_call_output", call_id: "c1", output: "PRIVATE_OUTPUT" }] };
  const copy = structuredClone(payload);
  const result = adaptCopilotResponses(payload);
  assert.deepEqual(payload, copy);
  assert.deepEqual(result.payload.input, payload.input);
  assert.deepEqual(result.payload.reasoning, payload.reasoning);
  assert.deepEqual(result.payload.include, ["reasoning.encrypted_content"]);
  assert.equal(result.payload.service_tier, undefined);
  assert.equal(result.payload.temperature, undefined);
  assert.equal(result.changes.length, 5);
  assert.doesNotMatch(JSON.stringify(result.changes), /PRIVATE/);
});

test("GPT can continue current and legacy Claude tool history without forwarding Claude signatures", () => {
  const custom = { type: "custom", name: "exec" };
  const adaptation = adaptClaudeRequest({ model: "claude-opus-5.5", input: "hi", tools: [custom] });
  const output = claudeResponse({ type: "message", id: "m1", model: "claude-opus-5-5", stop_reason: "tool_use", content: [
    { type: "thinking", thinking: "PRIVATE thought", signature: "PRIVATE_SIG" },
    { type: "tool_use", id: "toolu_test", name: adaptation.payload.tools[0].name, input: { input: "PRIVATE args" } }
  ] }, adaptation.toolMap).output;
  const nativeReasoning = { type: "reasoning", encrypted_content: "PRIVATE_OPENAI_REASONING" };
  const result = { type: "custom_tool_call_output", call_id: "toolu_test", output: "PRIVATE result" };
  for (const call of [output[1], { ...output[1], id: output[1].id.replace(/^ctc_/, "fc_") }]) {
    const payload = { model: "gpt-6-astra", input: [{ role: "user", content: "Continue" }, nativeReasoning, output[0], call, result] };
    const copy = structuredClone(payload);
    const adapted = adaptCopilotResponses(payload);
    assert.deepEqual(adapted.payload.input, [payload.input[0], nativeReasoning, output[1], result]);
    assert.deepEqual(payload, copy);
    assert.doesNotMatch(JSON.stringify(adapted.changes), /PRIVATE/);
  }
});

test("request audits identify harness call/output inconsistencies without exposing IDs or arguments", () => {
  const diagnostics = inspectRequest({ input: [
    { type: "reasoning", encrypted_content: "PRIVATE" },
    { type: "additional_tools", tools: [{ name: "PRIVATE" }] },
    { type: "function_call", call_id: "PRIVATE_CALL", arguments: "{}" },
    { type: "custom_tool_call_output", call_id: "PRIVATE_CALL", output: "PRIVATE" },
    { type: "custom_tool_call_output", call_id: "PRIVATE_CALL", output: "PRIVATE" },
    { type: "function_call_output", call_id: "PRIVATE_MISSING", output: "PRIVATE" }
  ] });
  assert.equal(diagnostics.encrypted_reasoning_items, 1);
  assert.equal(diagnostics.embedded_tool_count, 1);
  assert.ok(diagnostics.issues.some(issue => issue.code === "orphan_tool_output" && issue.path === "input[5].call_id"));
  assert.ok(diagnostics.issues.some(issue => issue.code === "tool_call_type_mismatch"));
  assert.ok(diagnostics.issues.some(issue => issue.code === "duplicate_tool_output"));
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE/);
  const bounded = inspectRequest({ input: Array.from({ length: 100 }, () => null) });
  assert.equal(bounded.issue_count, 100);
  assert.equal(bounded.issues.length, 20);
  assert.equal(bounded.issues_truncated, true);
});

test("native transport only retries auth rejections, preserves 429, and never forwards client credentials", async () => {
  for (const statuses of [[401, 200], [403, 403], [429], [400], [503]]) {
    const calls = [], auth = [], events = [];
    const client = createCopilotClient({
      config: { copilotAccountType: "individual" },
      tokenManager: { async getAccessToken(options) { auth.push(options); return auth.length === 1 ? "OLD_TOKEN" : "NEW_TOKEN"; } },
      async requestImpl(url, options) {
        calls.push({ url, options });
        return { statusCode: statuses[calls.length - 1], headers: {}, body: { async dump() {} } };
      }
    });
    const result = await client.request("/openai/v1/responses", { method: "POST", body: "{}", stream: true,
      headers: { authorization: "PRIVATE_CLIENT", cookie: "PRIVATE_COOKIE" } },
    { stage() {}, event(name, data) { events.push({ name, ...data }); } });
    assert.equal(calls.length, statuses.length);
    assert.equal(result.statusCode, statuses.at(-1));
    assert.equal(calls[0].url.href, "https://api.githubcopilot.com/responses");
    assert.equal(calls[0].options.headers.authorization, "Bearer OLD_TOKEN");
    assert.equal(calls[0].options.headers.cookie, undefined);
    assert.equal(calls[0].options.headers.accept, "text/event-stream");
    if (calls.length === 2) {
      assert.deepEqual(auth[1], { staleToken: "OLD_TOKEN" });
      assert.equal(calls[1].options.headers.authorization, "Bearer NEW_TOKEN");
    }
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE|OLD_TOKEN|NEW_TOKEN/);
  }
});

test("native proxy correlates unmodified SSE, usage, adaptation, headers and redacted request structure", async t => {
  const records = [], captured = [];
  const responseBody = `data: ${JSON.stringify({ type: "response.completed", response: {
    id: "resp_test", status: "completed", usage: { input_tokens: 123, output_tokens: 7, total_tokens: 130,
      input_tokens_details: { cached_tokens: 100 }, output_tokens_details: { reasoning_tokens: 3 } }
  } })}\n\n`;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    captured.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { "content-type": "text/event-stream", "x-request-id": "copilot-test",
      "x-ratelimit-remaining-tokens": "999", "x-codexproxy-request-id": "do-not-overwrite-local-id" });
    res.end(responseBody);
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const config = loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct", STICKY_HIGH_MODELS: "gpt-6-astra" });
  const client = createCopilotClient({ config, tokenManager: { async getAccessToken() { return "PRIVATE_COPILOT"; } },
    requestImpl: (url, options) => request(`http://127.0.0.1:${upstream.address().port}${url.pathname}`, options) });
  const proxy = createProxyServer({ config, copilotClient: client,
    logger: { info(record) { records.push(structuredClone(record)); }, error(record) { records.push(structuredClone(record)); } } });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => proxy.close(resolve));
    await new Promise(resolve => upstream.close(resolve));
  });
  const body = JSON.stringify({ model: "gpt-6-astra", stream: true, input: "PRIVATE_PROMPT",
    service_tier: "fast", reasoning: { effort: "xhigh" } });
  const response = await fetch(`http://127.0.0.1:${proxy.address().port}/openai/v1/responses`, {
    method: "POST", headers: { "content-type": "application/json", cookie: "PRIVATE_COOKIE", originator: "codex_cli_rs" }, body
  });
  assert.equal(await response.text(), responseBody);
  const completed = records.findLast(record => record.event === "request.completed");
  assert.equal(response.headers.get("x-codexproxy-request-id"), completed.request_id);
  assert.equal(completed.transport, "direct");
  assert.equal(completed.client_app, "codex"); assert.equal(completed.provider, "github-copilot");
  assert.match(captured[0].headers["user-agent"], /^GitHubCopilotChat\//);
  assert.equal(completed.response.usage.total_tokens, 130);
  assert.equal(completed.response.usage.cached_input_tokens, 100);
  assert.equal(completed.response.usage.reasoning_output_tokens, 3);
  assert.equal(completed.response.rate_limits["x-request-id"], "copilot-test");
  assert.equal(completed.response.event_counts["response.completed"], 1);
  assert.equal(completed.request_body_sha256, createHash("sha256").update(body).digest("hex"));
  assert.equal(completed.forwarded_body_sha256, createHash("sha256").update(captured[0].body).digest("hex"));
  assert.notEqual(completed.request_body_sha256, completed.forwarded_body_sha256);
  assert.equal(JSON.parse(captured[0].body).reasoning.effort, "high");
  assert.equal(JSON.parse(captured[0].body).service_tier, undefined);
  assert.equal(captured[0].headers.cookie, undefined);
  assert.ok(records.some(record => record.event === "request.prepared" && record.changes.length === 2));
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});

test("native readiness failures and unsupported paths are explicit", async t => {
  const config = loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct" });
  const proxy = createProxyServer({ config, logger: quiet,
    copilotClient: { async checkReady() { throw new Error("PRIVATE INTERNAL"); } } });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const ready = await fetch(`${base}/readyz`);
  assert.equal(ready.status, 503);
  assert.equal((await ready.json()).error, "upstream_unavailable");
  const unsupported = await fetch(`${base}/openai/v1/chat/completions`, { method: "POST", body: "{}" });
  assert.equal(unsupported.status, 501);
  assert.ok(unsupported.headers.get("x-codexproxy-request-id"));
  const method = await fetch(`${base}/openai/v1/models`, { method: "POST", body: "{}" });
  assert.equal(method.status, 405);
});

async function imageProxy(t, env, requestImpl, logger = quiet) {
  const config = loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct", ...env });
  const copilotClient = createCopilotClient({ config, requestImpl,
    tokenManager: { async getAccessToken() { return "PRIVATE_COPILOT"; } } });
  const proxy = createProxyServer({ config, copilotClient, logger });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  return `http://127.0.0.1:${proxy.address().port}/openai/v1/images`;
}

test("Codex image generation maps the fixed alias and returns the original image and usage", async t => {
  const records = [], calls = [];
  const result = JSON.stringify({ created: 123, data: [{ b64_json: "PRIVATE_PNG" }],
    background: "transparent", usage: { input_tokens: 10, output_tokens: 50, total_tokens: 60 } });
  const base = await imageProxy(t, { STICKY_HIGH_MODELS: "gpt-image-2" }, async (url, options) => {
    calls.push({ url, options });
    return { statusCode: 200, headers: { "content-type": "application/json" }, body: [result] };
  }, { info: r => records.push(r), error: r => records.push(r) });
  const payload = { model: "gpt-image-2", prompt: "PRIVATE_PROMPT 画一只猫", background: "transparent", quality: "auto", size: "auto" };
  const response = await fetch(`${base}/generations`, { method: "POST", body: JSON.stringify(payload),
    headers: { "content-type": "application/json", authorization: "Bearer PRIVATE_CLIENT",
      "x-openai-actor-authorization": "PRIVATE_CLIENT", cookie: "PRIVATE_CLIENT" } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), result);
  assert.equal(calls.length, 1);
  const { url, options } = calls[0];
  assert.equal(url.href, "https://api.githubcopilot.com/v1/images/generations");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.accept, "application/json");
  assert.equal(options.headers.authorization, "Bearer PRIVATE_COPILOT");
  assert.doesNotMatch(JSON.stringify(options.headers), /PRIVATE_CLIENT/);
  assert.equal(options.headersTimeout, 300_000);
  assert.deepEqual(JSON.parse(options.body), { ...payload, model: "gpt-image-2.5-flare" });
  const completed = records.find(r => r.event === "request.completed");
  assert.equal(completed.request.model, "gpt-image-2");
  assert.equal(completed.response.usage.total_tokens, 60);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});

test("Copilot image responses report max as high to Codex without changing image data or rendering options", async t => {
  const image = { created: 123, quality: "max", usage: { total_tokens: 60 },
    data: [{ b64_json: "iVBORw0KGgo=", revised_prompt: "听荷", image_metadata: { quality: "max" } }] };
  const raw = Buffer.from(JSON.stringify(image));
  const base = await imageProxy(t, {}, async (url, options) => {
    assert.equal(JSON.parse(options.body).quality, "auto");
    return { statusCode: 200, headers: { "content-type": "application/json; charset=utf-8",
      "content-length": String(raw.length), etag: '"old"', "x-request-id": "keep" },
      body: [raw.subarray(0, raw.indexOf("max") + 1), raw.subarray(raw.indexOf("max") + 1)] };
  });
  for (const [route, extra] of [["generations", {}], ["edits", { images: [{ file_id: "img" }] }]]) {
    const response = await fetch(`${base}/${route}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-image-2", prompt: "portrait", quality: "auto", ...extra }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...image, quality: "high" });
    assert.equal(response.headers.get("etag"), null);
    assert.equal(response.headers.get("x-request-id"), "keep");
  }
});

test("image edits preserve ordered sources, masks and explicit model choices; upstream errors are not replayed or converted", async t => {
  const calls = [], records = [];
  const error = JSON.stringify({ error: { code: "image_too_large", message: "PRIVATE_ERROR" } });
  const base = await imageProxy(t, { COPILOT_ACCOUNT_TYPE: "enterprise", COPILOT_IMAGE_MODEL: "gpt-image-2.5-sunburst",
    UPSTREAM_HEADERS_TIMEOUT_MS: "12345" }, async (url, options) => {
    calls.push({ url, options });
    return { statusCode: 413, headers: { "content-type": "application/json" }, body: [error] };
  }, { info: r => records.push(r), error: r => records.push(r) });
  const edit = { prompt: "PRIVATE_PROMPT", images: [{ image_url: "data:image/png;base64,PRIVATE_IMAGE" }, { file_id: "PRIVATE_ID" }],
    mask: { image_url: "data:image/png;base64,PRIVATE_MASK" }, quality: "high", size: "auto" };
  for (const model of ["gpt-image-2", "gpt-image-2.5-flare"]) {
    const response = await fetch(`${base}/edits`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, ...edit }) });
    assert.equal(response.status, 413);
    assert.equal(await response.text(), error);
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.href, "https://api.enterprise.githubcopilot.com/v1/images/edits");
  assert.equal(calls[0].options.headersTimeout, 12345);
  assert.deepEqual(JSON.parse(calls[0].options.body), { model: "gpt-image-2.5-sunburst", ...edit });
  assert.deepEqual(JSON.parse(calls[1].options.body), { model: "gpt-image-2.5-flare", ...edit });
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});

test("native Images routes accept only non-streaming JSON POSTs and honor the configured byte limit", async t => {
  const base = await imageProxy(t, { STICKY_HIGH_MAX_BODY_BYTES: "64" }, async () => assert.fail("unexpected upstream"));
  assert.equal((await fetch(`${base}/generations`)).status, 405);
  assert.equal((await fetch(`${base}/variations`, { method: "POST" })).status, 501);
  for (const [body, type, status] of [['{"stream":true}', "application/json", 400], ["{", "application/json", 400],
    ["{}", "multipart/form-data", 415], ["x".repeat(65), "application/json", 413]]) {
    const response = await fetch(`${base}/edits`, { method: "POST", headers: { "content-type": type }, body });
    assert.equal(response.status, status);
    assert.equal((await response.json()).error, "invalid_request");
  }
});

test("an explicit incoming byte limit does not cap the adapted request", async t => {
  const body = '{ "model": "gpt-6-astra", "input": "你好" }\n';
  for (const sticky of [false, true]) {
    let requests = 0;
    const records = [];
    const config = loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct",
      STICKY_HIGH_MODELS: sticky ? "gpt-6-astra" : "", STICKY_HIGH_MAX_BODY_BYTES: String(Buffer.byteLength(body)) });
    const proxy = createProxyServer({ config,
      logger: { info(record) { records.push(record); }, error(record) { records.push(record); } },
      copilotClient: { async request(path, options) {
        requests++;
        if (sticky) {
          assert.ok(options.body.length > Buffer.byteLength(body));
          assert.equal(JSON.parse(options.body).reasoning.effort, "high");
        } else assert.equal(options.body.toString(), body);
        return { statusCode: 200, headers: { "content-type": "application/json" },
          body: (async function* () { yield "{}"; })() };
      } } });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => proxy.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${proxy.address().port}/openai/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" }, body
    });
    await response.text();
    assert.equal(response.status, 200);
    assert.equal(requests, 1);
    const completed = records.findLast(record => record.event === "request.completed");
    assert.equal(completed.client_status_code, response.status);
    assert.equal(completed.request.body_bytes, Buffer.byteLength(body));
  }
});

test("old turn images are replaced while current inputs, tool images and non-image history stay intact", () => {
  const image = { type: "input_image", image_url: "data:image/png;base64,PRIVATE_IMAGE", detail: "original" };
  const text = value => ({ type: "input_text", text: value });
  const payload = { input: [
    { role: "user", content: [text("Old question"), image] },
    { type: "function_call", call_id: "old", name: "screenshot", arguments: "{}" },
    { type: "function_call_output", call_id: "old", output: [image, text("Old observation")] },
    { type: "custom_tool_call", call_id: "old-custom", name: "exec", input: "screenshot" },
    { type: "custom_tool_call_output", call_id: "old-custom", output: [image] },
    { role: "assistant", content: "Done" },
    { role: "user", content: [image] },
    { role: "developer", content: "Current instructions" },
    { role: "user", content: "Compare these" },
    { type: "function_call", call_id: "new", name: "screenshot", arguments: "{}" },
    { type: "function_call_output", call_id: "new", output: [image] },
    { role: "user", content: "<external_browser_tabs>state</external_browser_tabs>" },
    { role: "user", content: [text("# AGENTS.md instructions for /repo"), text("<environment_context>state</environment_context>")] }
  ] };
  const copy = structuredClone(payload);
  const { payload: result, changes } = omitPreviousTurnImages(payload);
  assert.deepEqual(payload, copy);
  assert.equal(result.input.length, payload.input.length);
  assert.equal(result.input[0].content[1].type, "input_text");
  assert.equal(result.input[2].output[0].type, "input_text");
  assert.equal(result.input[4].output[0].type, "input_text");
  assert.deepEqual(result.input[0].content[0], text("Old question"));
  assert.deepEqual(result.input[2].output[1], text("Old observation"));
  for (const index of [1, 3, 5, 6, 7, 8, 9, 10, 11, 12]) assert.deepEqual(result.input[index], payload.input[index]);
  assert.equal(changes[0].count, 3);
  assert.doesNotMatch(JSON.stringify(changes), /PRIVATE/);
  assert.deepEqual(omitPreviousTurnImages(result), { payload: result, changes: [] });
});

test("explicit turn IDs preserve images across steering messages in the same turn", () => {
  const image = { type: "input_image", image_url: "data:image/png;base64,YQ==" };
  const user = turn => ({ role: "user", content: [image], internal_chat_message_metadata_passthrough: { turn_id: turn } });
  const payload = { input: [user("old"), { role: "assistant", content: "Done" }, user("current"),
    { type: "custom_tool_call_output", call_id: "current", output: [image] },
    user("current"), { role: "user", content: "Injected status", internal_chat_message_metadata_passthrough: {
      content_item_metadata: [{ provenance: { type: "harness" } }] } }] };
  const result = omitPreviousTurnImages(payload);
  assert.equal(result.payload.input[0].content[0].type, "input_text");
  assert.deepEqual(result.payload.input.slice(1), payload.input.slice(1));
  assert.equal(result.changes[0].count, 1);
});

test("images are retained when there is no user boundary or only one user turn", () => {
  const output = { type: "custom_tool_call_output", call_id: "current", output: [
    { type: "input_image", image_url: "data:image/png;base64,YQ==" }] };
  for (const input of [[output], [{ role: "user", content: "Inspect" }, output],
    [output, { role: "user", content: "<environment_context>state</environment_context>" }], "Hello"]) {
    const payload = { input };
    assert.deepEqual(omitPreviousTurnImages(payload), { payload, changes: [] });
  }
});

test("opt-in pruning releases old data before EOF and preserves same-turn steering and screenshots", () => {
  const image = { type: "input_image", image_url: "data:image/png;base64,YQ==" };
  const id = turn_id => ({ internal_chat_message_metadata_passthrough: { turn_id } });
  const input = [
    { role: "user", content: [image] },
    { type: "function_call_output", call_id: "old", output: [image] },
    { role: "user", content: [image], ...id("current") },
    { type: "custom_tool_call_output", call_id: "current", output: [image], ...id("current") },
    { role: "user", content: '\ufeff继续 🖼️ "],\\"', ...id("current") },
    { role: "user", content: "<environment_context>state</environment_context>" }
  ];
  const parser = createResponsesParser({ pruneImages: true });
  const prefix = '{"tags":[1,2],"in\\u0070ut":' + JSON.stringify(input).slice(0, -1);
  let changed = false;
  for (const byte of Buffer.from(prefix)) changed = parser.write(Buffer.from([byte]));
  assert.equal(changed, true);
  const tools = [{ name: "example", input: [{ role: "user", content: [image] }] }];
  parser.write(Buffer.from('],"tools":' + JSON.stringify(tools) + '}'));
  const { payload, turnStart } = parser.end();
  assert.equal(payload.input[0].content[0].image_url, undefined);
  assert.equal(payload.input[1].output[0].image_url, undefined);
  const filtered = omitPreviousTurnImages(payload, turnStart);
  assert.equal(filtered.changes[0].count, 2);
  assert.deepEqual(filtered.payload.input.slice(2), input.slice(2));
  assert.deepEqual(filtered.payload.tags, [1, 2]);
  assert.deepEqual(filtered.payload.tools, tools);
});

test("streamed input arrays keep JSON semantics, including empty arrays and malformed tails", () => {
  for (const body of [
    '{"input":[ \r\n ],"tools":[[1,2]]}',
    '{"input":[null,[{"a":[3,4]}],"x,y",true,2.34e-4],"meta":{"input":[1]}}',
    '{"input":"[not,an,array]","x:y":[]}',
    '{"input":[1,2],"input":[3]}'
  ]) {
    const parser = createResponsesParser();
    parser.write(Buffer.from(body));
    assert.deepEqual(parser.end().payload, JSON.parse(body));
  }
  for (const body of ['{"input":[,]}', '{"input":[{},]}', '{"input":[1,,2]}', '{"input":[1 2]}',
    '{"input":[{"role":"user"}', '{"input":[1]}garbage', '{"input":["unterminated]}']) {
    const parser = createResponsesParser();
    assert.throws(() => { parser.write(Buffer.from(body)); parser.end(); }, SyntaxError);
  }
});

test("opaque PNGs choose the smallest encoded URL and retain JPEG when WebP cannot encode", async () => {
  const compress = createImageCompressor();
  const width = 256;
  const pixels = Buffer.alloc(width * width * 3);
  for (let i = 0; i < width * width; i++) {
    const x = i % width, y = Math.floor(i / width);
    pixels.fill(128 + 120 * Math.sin((x * x + y * y) / 40), i * 3, i * 3 + 3);
  }
  const textured = await sharp(pixels, { raw: { width, height: width, channels: 3 } }).png().toBuffer();
  // Too wide for WebP, but well within the input pixel limit.
  const wide = await sharp({ create: { width: 16385, height: 1, channels: 3, background: "red" } })
    .png({ compressionLevel: 0 }).toBuffer();
  const url = (type, bytes) => "data:image/" + type + ";base64," + bytes.toString("base64");
  const content = [textured, wide].map(png => ({ type: "input_image", image_url: url("png", png) }));
  const changes = [];
  await compress({ input: [{ role: "user", content }] }, changes);
  const jpeg = url("jpeg", await sharp(textured).jpeg({ quality: 90 }).toBuffer());
  const webp = url("webp", await sharp(textured).webp({ quality: 85, effort: 3 }).toBuffer());
  assert.equal(content[0].image_url.length, Math.min(jpeg.length, webp.length, url("png", textured).length));
  assert.equal(content[1].image_url, url("jpeg", await sharp(wide).jpeg({ quality: 90 }).toBuffer()));
  assert.ok(changes.some(c => c.action === "compress_png_to_jpeg"));
});

test("native forwarding preserves compressed user and tool images across turns by default", async t => {
  const captured = [], records = [];
  const proxy = createProxyServer({
    config: loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct" }),
    logger: { info: r => records.push(r), error: r => records.push(r) },
    copilotClient: { async request(path, options) {
      captured.push(options);
      return { statusCode: 200, headers: { "content-type": "application/json" }, body: ["{}"] };
    } }
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const url = `http://127.0.0.1:${proxy.address().port}/openai/v1/responses`;
  const image = image_url => ({ type: "input_image", image_url, detail: "original" });
  const png = async (color, alpha = 1, width = 96, height = 48) => {
    const data = await sharp({ create: { width, height, channels: 4,
      background: { r: color, g: 100, b: 200, alpha } } }).png({ compressionLevel: 0 }).toBuffer();
    return image("data:image/png;base64," + data.toString("base64"));
  };
  const transparent = await png(40, 0.5);
  const unchanged = [await png(40, 0.5, 1, 1), image("data:image/png;base64,iVBORw0KGgo="),
    image("https://example.com/screenshot.png"), image("data:image/jpeg;base64,YQ==")];
  const input = [
    { role: "user", content: [await png(0)] }, { role: "assistant", content: "OK" },
    { role: "user", content: [await png(10)] },
    { type: "function_call_output", output: [await png(20), ...unchanged] },
    { type: "custom_tool_call_output", output: [{ type: "input_text", text: "new" }, await png(30), transparent] }
  ];
  for (let i = 0; i < 2; i++) {
    if (i) input.push({ role: "assistant", content: "Done" }, { role: "user", content: "Compare the images" });
    const body = JSON.stringify({ model: "gpt-6.3-astra", input });
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    await response.text();
    assert.equal(response.status, 200);
    const forwarded = captured[i].body;
    assert.ok(forwarded.length < Buffer.byteLength(body));
    assert.equal(Number(captured[i].headers["content-length"]), forwarded.length);
    const items = JSON.parse(forwarded).input;
    assert.equal(items[0].content[0].type, "input_image");
    assert.deepEqual(items[3].output.slice(1), unchanged);
    assert.deepEqual(items[4].output[0], input[4].output[0]);
    for (const part of [items[0].content[0], items[2].content[0], items[3].output[0], items[4].output[1]]) {
      assert.equal(part.detail, "original");
      assert.match(part.image_url, /^data:image\/webp;base64,/);
      const { format, width, height } = await sharp(Buffer.from(part.image_url.split(",")[1], "base64")).metadata();
      assert.deepEqual([format, width, height], ["webp", 96, 48]);
    }
    const webp = items[4].output[2];
    assert.equal(webp.detail, "original");
    assert.match(webp.image_url, /^data:image\/webp;base64,/);
    const decoded = sharp(Buffer.from(webp.image_url.split(",")[1], "base64"));
    const { format, width, height } = await decoded.metadata();
    assert.deepEqual([format, width, height], ["webp", 96, 48]);
    const original = sharp(Buffer.from(transparent.image_url.split(",")[1], "base64"));
    assert.deepEqual(await decoded.extractChannel("alpha").raw().toBuffer(),
      await original.extractChannel("alpha").raw().toBuffer());
    const prepared = records.findLast(r => r.event === "request.prepared");
    const webpChange = prepared.changes.find(c => c.action === "compress_png_to_webp");
    assert.equal(webpChange.count, 5);
    assert.equal(webpChange.saved_bytes, JSON.stringify(input).length - JSON.stringify(items).length);
    assert.equal(webpChange.cache_hits, 5 * i);
    assert.equal(prepared.request.body_bytes, Buffer.byteLength(body));
    assert.equal(prepared.request.forwarded_body_bytes, forwarded.length);
    if (i) {
      const previous = JSON.parse(captured[0].body).input;
      assert.deepEqual(items, [...previous, ...input.slice(previous.length)]);
    }
  }
  assert.doesNotMatch(JSON.stringify(records), /data:image/);
});

test("opt-in pruning handles requests larger than 32 MiB with original and forwarded telemetry", async t => {
  const records = [], captured = [];
  const proxy = createProxyServer({
    config: loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct",
      COPILOT_OMIT_PREVIOUS_TURN_IMAGES: "true" }),
    logger: { info: record => records.push(record), error: record => records.push(record) },
    copilotClient: { async request(path, options) {
      captured.push(options);
      return { statusCode: 200, headers: { "content-type": "application/json" },
        body: (async function* () { yield "{}"; })() };
    } }
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const url = 'http://127.0.0.1:' + proxy.address().port + '/openai/v1/responses';
  const old = Buffer.from('{"role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,' +
    "A".repeat(1024 * 1024) + '"}]},{"role":"assistant","content":"OK"},');
  const current = { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,Yg==" }] };
  const parts = [Buffer.from('{"model":"gpt-6-astra","input":['), ...Array(33).fill(old),
    Buffer.from(JSON.stringify(current) + ']}')];
  const bytes = parts.reduce((sum, part) => sum + part.length, 0);
  const digest = parts.reduce((hash, part) => hash.update(part), createHash("sha256")).digest("hex");
  for (const chunked of [false, true]) {
    const headers = { "content-type": "application/json" };
    if (!chunked) headers["content-length"] = String(bytes);
    const status = await new Promise((resolve, reject) => {
      const req = http.request(url, { method: "POST", headers }, res => {
        res.resume(); res.on("error", reject); res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      for (const part of parts) req.write(part);
      req.end();
    });
    assert.equal(status, 200);
    const { body, hasImages } = captured.at(-1);
    assert.ok(body.length < 10000);
    assert.equal(hasImages, true);
    assert.deepEqual(JSON.parse(body).input.at(-1), current);
    const prepared = records.findLast(r => r.event === "request.prepared");
    assert.equal(prepared.request.body_bytes, bytes);
    assert.equal(prepared.request_body_sha256, digest);
    assert.equal(prepared.request.forwarded_body_bytes, body.length);
    assert.equal(prepared.forwarded_body_sha256, createHash("sha256").update(body).digest("hex"));
    assert.equal(prepared.request_shape.content_parts.types.input_image, 34);
    assert.equal(prepared.forwarded_shape.content_parts.types.input_image, 1);
    assert.equal(prepared.changes.find(c => c.action === "omit_previous_turn_images").count, 33);
  }
  const invalid = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: '{"input":[{"role":"user","content":[{"type":"input_image"}]},{"role":"assistant"},{"role":"user","content":"new"}]' });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, "invalid_request");
  assert.equal(captured.length, 2);
});

for (const [model, chunked] of [["gpt-6-astra", false], ["claude-opus-5.5", true]]) {
  test(`native ${model} keeps old and current images larger than 5 MB by default`, async t => {
    const captured = [], records = [];
    const proxy = createProxyServer({ config: loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct" }),
      logger: { info: r => records.push(r), error: r => records.push(r) },
      copilotClient: { async request(path, options) {
        captured.push({ path, payload: JSON.parse(options.body), bytes: options.body.length });
        assert.equal(Number(options.headers["content-length"]), options.body.length);
        const response = model.startsWith("claude-") ? { id: "msg_test", type: "message", role: "assistant", model,
          content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 } } : {};
        return { statusCode: 200, headers: { "content-type": "application/json" },
          body: (async function* () { yield JSON.stringify(response); })() };
      } } });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => proxy.close(resolve)));
    const url = `http://127.0.0.1:${proxy.address().port}/openai/v1/responses`;
    const largeImage = { type: "input_image", image_url: `data:image/png;base64,${"A".repeat(5_100_000)}` };
    const currentImage = { type: "input_image", image_url: "data:image/png;base64,YQ==" };
    const payload = { model, tools: [{ type: "function", name: "screenshot", parameters: { type: "object", properties: {} } }],
      input: [{ role: "user", content: [largeImage] }, { role: "assistant", content: "Old image inspected" },
        { role: "user", content: [currentImage] },
        { type: "function_call", call_id: "current-call", name: "screenshot", arguments: "{}" },
        { type: "function_call_output", call_id: "current-call", output: [currentImage] }] };
    const body = JSON.stringify(payload);
    let status;
    if (chunked) {
      status = await new Promise((resolve, reject) => {
        const req = http.request(url, { method: "POST", headers: { "content-type": "application/json" } }, res => {
          res.resume(); res.on("error", reject); res.on("end", () => resolve(res.statusCode));
        });
        req.on("error", reject); req.write(body.slice(0, 1000)); req.end(body.slice(1000));
      });
    } else {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
      status = response.status; await response.text();
    }
    assert.equal(status, 200);
    assert.equal(captured.length, 1);
    assert.ok(captured[0].bytes > 5_000_000);
    const forwarded = captured[0].payload;
    if (model.startsWith("claude-")) {
      assert.equal(captured[0].path, "/v1/messages");
      assert.equal(forwarded.messages[0].content[0].source.data, largeImage.image_url.split(",")[1]);
      assert.equal(forwarded.messages[2].content[0].source.data, "YQ==");
      assert.equal(forwarded.messages.at(-1).content[0].content[0].source.data, "YQ==");
    } else {
      assert.deepEqual(forwarded.input, payload.input);
    }
    const prepared = records.find(r => r.event === "request.prepared");
    assert.ok(prepared.request.body_bytes > 5_000_000);
    assert.equal(prepared.request.forwarded_body_bytes, captured[0].bytes);
    assert.ok(!prepared.changes.some(c => c.action === "omit_previous_turn_images"));
    // The upstream decides its own payload limit; current images are not removed.
    payload.input[2].content = [largeImage];
    const oversized = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    assert.equal(oversized.status, 200);
    await oversized.text();
    assert.equal(captured.length, 2);
    assert.ok(captured[1].bytes > 5_000_000);
    if (model.startsWith("claude-")) assert.equal(captured[1].payload.messages[2].content[0].source.data, "A".repeat(5_100_000));
    else assert.deepEqual(captured[1].payload.input[2].content, [largeImage]);
  });
}

for (const model of ["gpt-6-astra", "claude-opus-5.5", "gemini-3.1-pro"]) {
  test(`upstream 413 for ${model} becomes a Codex context error without replaying the request`, async t => {
    const records = [];
    let attempts = 0;
    const compressed = model === "gpt-6-astra";
    const original = compressed ? gzipSync("<html>Payload Too Large</html>") : Buffer.from('{"error":{"code":"request_too_large"}}');
    const proxy = createProxyServer({ config: loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct" }),
      logger: { info: r => records.push(r), error: r => records.push(r) },
      copilotClient: { async request() {
        attempts++;
        return { statusCode: 413, headers: { "content-type": compressed ? "text/html" : "application/json",
          "content-length": String(original.length), ...(compressed ? { "content-encoding": "gzip" } : {}), "x-request-id": "upstream-size-error" },
          body: (async function* () { yield original; })() };
      } } });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => proxy.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${proxy.address().port}/openai/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, input: "Continue", stream: true })
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("content-encoding"), null);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.equal(response.headers.get("x-request-id"), "upstream-size-error");
    const result = await response.json();
    assert.equal(result.error.type, "invalid_request_error");
    assert.equal(result.error.code, "context_length_exceeded");
    assert.equal(attempts, 1);
    const completed = records.findLast(r => r.event === "request.completed");
    assert.equal(completed.response.status_code, 413);
    assert.equal(completed.response.bytes, original.length);
    assert.equal(completed.client_status_code, 400);
    assert.equal(completed.error_origin, "upstream");
  });
}

test("an explicit local limit returns 413, not a fabricated model context error", async t => {
  let attempts = 0;
  const proxy = createProxyServer({ config: loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_TRANSPORT: "direct",
    STICKY_HIGH_MAX_BODY_BYTES: "128" }), logger: quiet,
    copilotClient: { async request() { attempts++; throw new Error("Request must be rejected before reaching the upstream"); } } });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => proxy.close(resolve)));
  const url = `http://127.0.0.1:${proxy.address().port}/openai/v1/responses`;
  const body = JSON.stringify({ model: "gpt-6-astra", input: "x".repeat(256) });
  const fixed = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(fixed.status, 413);
  assert.equal((await fixed.json()).error, "invalid_request");
  const chunked = await new Promise((resolve, reject) => {
    const req = http.request(url, { method: "POST", headers: { "content-type": "application/json" } }, res => {
      let text = ""; res.on("data", chunk => text += chunk); res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on("error", reject); req.write(body.slice(0, 40)); req.end(body.slice(40));
  });
  assert.equal(chunked.status, 413);
  assert.equal(chunked.body.error, "invalid_request");
  assert.match(chunked.body.message, /STICKY_HIGH_MAX_BODY_BYTES/);
  assert.equal(attempts, 0);
});

test("unrelated errors and non-inference 413 responses retain their original status and body", async t => {
  const original = '{"error":{"code":"unrelated_error","message":"Keep this response"}}';
  for (const [statusCode, path] of [[400, "/responses"], [429, "/responses"], [413, "/files"]]) {
    const proxy = createProxyServer({ config: loadConfig({ UPSTREAM_PROVIDER: "github-copilot", COPILOT_PROXY_API_KEY: "test-key" }),
      logger: quiet, requestImpl: async () => ({ statusCode, headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(original)) },
        body: (async function* () { yield original; })() }) });
    await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => proxy.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${proxy.address().port}/openai/v1${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}"
    });
    assert.equal(response.status, statusCode);
    assert.equal(await response.text(), original);
  }
});
