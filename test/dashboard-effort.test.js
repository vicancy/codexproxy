import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { normalizeRecord, modelKey, tokenFields } from "../src/dashboard/metrics.js";
import { buildEffortComparison } from "../src/dashboard/effort.js";
import { renderEffortComparison } from "../dashboard/effort.js";
import { createDashboardServer } from "../src/dashboard/server.js";

const settings = { currency: "USD", rates: [{ provider: "azure", model: "a", input: 10, cached: 1, output: 20 }] };
const unknownUsage = Object.fromEntries(tokenFields.map(k => [k, null]));
function row(effort = "high", extra = {}) {
  return { ...normalizeRecord({ request_id: randomUUID(), event: "request.completed", method: "POST", path: "/openai/v1/responses",
    timestamp: new Date().toISOString(), provider: "azure", client_app: "codex", duration_ms: 1000, outcome: "completed",
    request: { model: "alias", requested_reasoning_effort: "ultra", reasoning_effort: effort },
    response: { model: "a", first_text_ms: 500, usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 40 } }
  }), ...extra };
}

test("effort cohorts use forwarded level, preserve none and unknown, and separate model/app/upstream", () => {
  const rewritten = row();
  assert.equal(rewritten.requested_effort, "ultra"); assert.equal(rewritten.effort, "high");
  const rows = [rewritten, row("low"), row("none"), row(null), row(undefined, { effort: undefined }),
    row("high", { actual_model: "b" }), row("high", { client_app: "github-copilot" }),
    row("high", { provider: "github-copilot" }), row("high", { actual_model: null }),
    row("high", { actual_model: null, requested_model: "other-alias" })];
  const result = buildEffortComparison(rows, settings);
  assert.equal(result.known_effort, 8); assert.equal(result.requests, 10); assert.equal(result.cohorts.length, 9);
  const sameRoute = result.cohorts.filter(c => c.actual_model === "a" && c.provider === "azure" && c.client_app === "codex");
  assert.deepEqual(sameRoute.map(c => c.effort), ["none", "low", "high", null]);
  assert.equal(sameRoute[3].requests, 2); assert.ok(result.cohorts.every(c => c.effort !== "ultra"));
});

test("averages and medians use reporting calls; missing usage and zero have different meanings", () => {
  const missing = row("high", { usage: unknownUsage, outcome: "http_error", status: 429 });
  const large = row("high", { usage: { input_tokens: 3000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 0 }, duration_ms: 9000 });
  const c = buildEffortComparison([row(), missing, large], settings).cohorts[0];
  assert.deepEqual(c.tokens.input_tokens, { value: 4000, count: 2, mean: 2000, median: 2000 });
  assert.deepEqual(c.tokens.uncached_input_tokens, { value: 2200, count: 2, mean: 1100, median: 1100 });
  assert.deepEqual(c.tokens.reasoning_output_tokens, { value: 40, count: 2, mean: 20, median: 20 });
  assert.equal(c.tokens.output_tokens.value, 400); // reasoning is already included
  assert.equal(c.priced_count, 2); assert.ok(Math.abs(c.mean_cost - 0.0159) < 1e-10);
  assert.equal(c.requests, 3); assert.equal(c.errors, 1); assert.equal(c.limited, 1); assert.equal(c.duration_p95, 9000);
  const unknown = buildEffortComparison([missing], settings).cohorts[0];
  assert.equal(unknown.mean_cost, null); assert.equal(unknown.tokens.input_tokens.mean, null);
  const free = buildEffortComparison([row()], { ...settings, rates: [{ ...settings.rates[0], input: 0, cached: 0, output: 0 }] }).cohorts[0];
  assert.equal(free.mean_cost, 0);
});

test("effort page handles empty/missing samples, escapes labels and shows subset coverage", () => {
  for (const rows of [[], [row(null, { actual_model: '<img src=x onerror="alert(1)">', usage: unknownUsage })], [row()]]) {
    const html = renderEffortComparison({ effort_comparison: buildEffortComparison(rows, settings), settings });
    assert.doesNotMatch(html, /<img|NaN|Infinity|undefined/);
    assert.match(html, /Reasoning tokens are included in output/);
  }
  const html = renderEffortComparison({ effort_comparison: buildEffortComparison([row(), row("low")], settings), settings });
  assert.match(html, /Cache breakdown/); assert.match(html, /Observed token totals/);
});

test("effort API respects time, app, provider and model filters and serves its page module", async t => {
  const records = [row(), row("low"), row("medium", { time: Date.now() - 86400000 }),
    row("ultra", { actual_model: "b" }), row("max", { client_app: "github-copilot" }), row("xhigh", { provider: "github-copilot" })];
  const server = createDashboardServer({
    store: { get: () => settings, count: () => records.length, rows: (since = 0) => records.filter(r => r.time >= since), annotations: () => ({}) },
    sessions: { refresh: async () => {}, enrich: r => r, status: () => ({}) }, journal: { status: {} }, pricing: { snapshot: () => ({ rates: [] }) }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const result = await fetch(`${base}/api/data?range=1h&client_app=codex&provider=azure&model=${encodeURIComponent(modelKey(records[0]))}`).then(r => r.json());
  assert.equal(result.effort_comparison.requests, 2);
  assert.deepEqual(result.effort_comparison.cohorts.map(c => c.effort), ["low", "high"]);
  const module = await fetch(`${base}/effort.js`); assert.equal(module.status, 200); assert.match(module.headers.get("content-type"), /javascript/);
});
