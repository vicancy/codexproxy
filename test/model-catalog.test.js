import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.js";
import { createProxyServer } from "../src/proxy.js";

const quiet = { info() {}, error() {} };
const upstreamModel = (id, overrides = {}) => ({ id, name: id, model_picker_enabled: true,
  supported_endpoints: ["/responses"], capabilities: { type: "chat",
    supports: { streaming: true, tool_calls: true, reasoning_effort: ["low", "high"] },
    limits: { max_context_window_tokens: 200000, max_prompt_tokens: 180000 } }, ...overrides });
const template = { models: [{ slug: "existing-model", display_name: "Existing model", visibility: "list",
  supported_in_api: true, base_instructions: "Keep these model instructions unchanged.",
  model_messages: { instructions_template: "Keep this prompt unchanged." },
  supported_reasoning_levels: [{ effort: "ultra", description: "Ultra" }], default_reasoning_level: "ultra",
  context_window: 1000000, future_capability: { enabled: true }, use_responses_lite: true,
  service_tiers: [{ id: "priority" }], supports_search_tool: true }] };
async function setup(t, { configured = true, provider = "github-copilot", transport = "direct" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "codexproxy-catalog-"));
  const path = join(directory, "models.json");
  const config = loadConfig({ UPSTREAM_PROVIDER: provider, COPILOT_TRANSPORT: transport, COPILOT_PROXY_API_KEY: "PRIVATE_KEY",
    ...(configured ? { CODEX_MODEL_CATALOG_FILE: path } : {}) });
  const upstream = { data: [upstreamModel("existing-model"), upstreamModel("new-model")] };
  const state = { status: 200, body: upstream, requests: [] };
  const request = async (url, options) => {
    state.requests.push({ url: String(url), options });
    return { statusCode: state.status, headers: { "content-type": "application/json" },
      body: (async function* () { yield typeof state.body === "string" ? state.body : JSON.stringify(state.body); })() };
  };
  const proxy = createProxyServer({ config, logger: quiet, requestImpl: request,
    ...(provider === "github-copilot" && transport === "direct" ? { copilotClient: { request } } : {}) });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise(resolve => proxy.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return { path, base: `http://127.0.0.1:${proxy.address().port}`, upstream, state };
}

test("Copilot drives catalog membership and capabilities while Codex templates preserve instructions", async t => {
  const { path, base, upstream, state } = await setup(t);
  await writeFile(path, JSON.stringify(template));
  const response = await fetch(`${base}/codex/models?client_version=0.174.0`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { models } = await response.json();
  assert.deepEqual(models.map(m => m.slug), ["existing-model", "new-model"]);
  assert.equal(state.requests[0].url, "/openai/v1/models");
  assert.equal(models[0].base_instructions, template.models[0].base_instructions);
  assert.deepEqual(models[0].model_messages, template.models[0].model_messages);
  assert.deepEqual(models[0].future_capability, template.models[0].future_capability);
  assert.deepEqual(models[0].supported_reasoning_levels.map(level => level.effort), ["low", "high"]);
  assert.equal(models[0].default_reasoning_level, "high");
  assert.equal(models[0].context_window, 200000);
  assert.equal(models[0].auto_compact_token_limit, 153000);
  assert.deepEqual(models[0].input_modalities, ["text"]);
  assert.equal(models[0].use_responses_lite, false);
  assert.equal(models[0].supports_search_tool, false);
  assert.deepEqual(models[0].service_tiers, []);
  assert.equal(models[1].model_messages, undefined);
  assert.notEqual(models[1].base_instructions, template.models[0].base_instructions);
  const updated = structuredClone(template);
  updated.models[0].base_instructions = "Updated instructions";
  await writeFile(path, JSON.stringify(updated));
  assert.equal((await (await fetch(`${base}/codex/models`)).json()).models[0].base_instructions, "Updated instructions");
  upstream.data.splice(0, 1, upstreamModel("future-model"));
  assert.deepEqual((await (await fetch(`${base}/codex/models`)).json()).models.map(m => m.slug), ["future-model", "new-model"]);
  assert.deepEqual(await (await fetch(`${base}/openai/v1/models`)).json(), upstream);
});

test("Copilot advertises tool search only for the exact gpt-6.3-astra model", async t => {
  const { path, base, upstream } = await setup(t);
  await writeFile(path, JSON.stringify(template));
  upstream.data.push(upstreamModel("gpt-6.3-astra"), upstreamModel("gpt-6.3-astra-preview"), upstreamModel("gpt-6-luna"));
  const { models } = await (await fetch(`${base}/codex/models`)).json();
  assert.deepEqual(models.filter(m => m.supports_search_tool).map(m => m.slug), ["gpt-6.3-astra"]);
});

test("catalog filters account policy, hidden models and unsupported protocols instead of hard-coding model IDs", async t => {
  const { path, base, upstream } = await setup(t);
  await writeFile(path, JSON.stringify(template));
  const claude = upstreamModel("claude-future", { supported_endpoints: ["/v1/messages"] });
  Object.assign(claude.capabilities.supports, { adaptive_thinking: true, vision: true });
  const gemini = upstreamModel("gemini-future", { supported_endpoints: ["/chat/completions", "/interactions"] });
  Object.assign(gemini.capabilities.supports, { reasoning_effort: ["low", "high", "xhigh"], parallel_tool_calls: true });
  upstream.data = [upstreamModel("future-provider"), claude, gemini,
    upstreamModel("future-provider"),
    upstreamModel("hidden", { model_picker_enabled: false }),
    upstreamModel("disabled", { policy: { state: "disabled" } }),
    upstreamModel("unconfigured", { policy: { state: "unconfigured" } }),
    upstreamModel("chat-only", { supported_endpoints: ["/chat/completions"] }),
    upstreamModel("gemini-interactions-only", { supported_endpoints: ["/interactions"] }),
    upstreamModel("claude-legacy", { supported_endpoints: ["/v1/messages"] }),
    upstreamModel("embedding", { capabilities: { type: "embeddings" } }),
    upstreamModel("no-streaming", { capabilities: { type: "chat", supports: { tool_calls: true } } })];
  const { models } = await (await fetch(`${base}/codex/models`)).json();
  assert.deepEqual(models.map(m => m.slug), ["future-provider", "claude-future", "gemini-future"]);
  assert.ok(models.every(m => m.supports_search_tool === false));
  assert.deepEqual(models[1].input_modalities, ["text", "image"]);
  assert.equal(models[1].default_reasoning_summary, "detailed");
  assert.deepEqual(models[2].supported_reasoning_levels.map(level => level.effort), ["low", "high", "xhigh"]);
  assert.equal(models[2].supports_parallel_tool_calls, true);
});

test("Copilot discovery failures are explicit, do not serve stale membership, and recover", async t => {
  const { path, base, upstream, state } = await setup(t);
  await writeFile(path, JSON.stringify(template));
  assert.equal((await fetch(`${base}/codex/models`)).status, 200);
  for (const [status, body] of [[503, "PRIVATE upstream error"], [200, "PRIVATE malformed JSON"],
    [200, { models: [] }], [200, { data: [] }]]) {
    Object.assign(state, { status, body });
    const response = await fetch(`${base}/codex/models`);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "catalog_unavailable");
  }
  Object.assign(state, { status: 200, body: upstream });
  assert.equal((await fetch(`${base}/codex/models`)).status, 200);
});

test("Copilot bridge discovery uses its configured authenticated models endpoint", async t => {
  const { path, base, state } = await setup(t, { transport: "bridge" });
  await writeFile(path, JSON.stringify(template));
  assert.equal((await fetch(`${base}/codex/models`)).status, 200);
  assert.equal(state.requests[0].url, "http://127.0.0.1:4141/v1/models");
  assert.equal(state.requests[0].options.headers.authorization, "Bearer PRIVATE_KEY");
});

test("Azure file catalogs retain their full metadata and reload without Copilot discovery", async t => {
  const { path, base, state } = await setup(t, { provider: "azure" });
  await writeFile(path, JSON.stringify(template));
  assert.deepEqual(await (await fetch(`${base}/codex/models`)).json(), template);
  assert.equal(state.requests.length, 0);
});

test("catalog load errors are explicit and do not expose file contents", async t => {
  const { path, base } = await setup(t);
  for (const body of [null, "PRIVATE malformed JSON", JSON.stringify({ data: [{ id: "copilot-format" }] }),
    JSON.stringify({ models: [{ slug: "same" }, { slug: "same" }] })]) {
    if (body !== null) await writeFile(path, body);
    const response = await fetch(`${base}/codex/models`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "catalog_unavailable", message: "The Codex template or upstream model catalog cannot be loaded" });
  }
});

test("unconfigured catalogs and unsupported methods fail without falling through to inference", async t => {
  const { base } = await setup(t, { configured: false });
  const response = await fetch(`${base}/codex/models`);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "catalog_not_configured");
  const post = await fetch(`${base}/codex/models`, { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET");
});
