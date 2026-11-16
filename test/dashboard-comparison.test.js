import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { buildCompletionComparison } from "../src/dashboard/comparison.js";
import { modelKey } from "../src/dashboard/metrics.js";
import { createDashboardServer } from "../src/dashboard/server.js";
import { renderCompletionComparison } from "../dashboard/comparison.js";

const settings = { currency: "USD", rates: [{ provider: "azure", model: "a", input: 10, cached: 1, output: 20 }] };
const now = Date.now();
function row(session = "one", extra = {}) {
  return { id: randomUUID(), time: now, started: now - 1000, session_key: `session:${session}`, session_title: session,
    session_archived: true, client_app: "codex", provider: "azure", actual_model: "a", requested_model: "alias", outcome: "completed",
    duration_ms: 1000, first_text_ms: 100, first_byte_ms: 50,
    usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 }, ...extra };
}

test("completion cohorts weight sessions equally and keep harness, provider and task type separate", () => {
  const rows = [row(), row("two"), row("two"), row("two", { outcome: "cancelled" }),
    row("app", { client_app: "github-copilot" }), row("upstream", { provider: "github-copilot" }), row("task"),
    row("open", { session_archived: false }), row("overridden")];
  const annotations = { "session:task": { outcome: "resolved", category: "Code review" }, "session:overridden": { outcome: "in_progress" } };
  const result = buildCompletionComparison(rows, settings, annotations, { until: now });
  assert.equal(result.completed, 5); assert.equal(result.not_completed, 2); assert.equal(result.cohorts.length, 4);
  const group = result.cohorts.find(c => c.sessions === 2);
  assert.deepEqual(group.metrics.calls, { count: 2, median: 2, mean: 2, min: 1, max: 3 });
  assert.equal(group.metrics.input_tokens.median, 2000); assert.equal(group.metrics.output_tokens.median, 200);
  assert.equal(group.metrics.cached_input_tokens.median, 1600); assert.equal(group.metrics.uncached_input_tokens.median, 400);
  assert.equal(group.metrics.reasoning_output_tokens.median, 80);
  assert.equal(result.manual_completed, 1); assert.equal(result.archive_completed, 4);
  const category = buildCompletionComparison(rows, settings, annotations, { until: now, category: "Code review" });
  assert.equal(category.completed, 1); assert.equal(category.not_completed, 0);
  assert.deepEqual(category.categories, ["", "Code review"]);
});

test("time and model filters select sessions without dropping older calls or hiding mixed configurations", () => {
  const current = row("mixed"), older = row("mixed", { time: now - 86400000, actual_model: "b" });
  const result = buildCompletionComparison([current, older, row("unconfirmed", { actual_model: null })], settings, {},
    { since: now - 3600000, until: now, model: modelKey(current), clientApp: "codex", provider: "azure" });
  assert.equal(result.completed, 1); assert.equal(result.comparable, 0);
  assert.equal(result.mixed[0].requests, 2); assert.equal(result.mixed[0].tokens.input_tokens.value, 2000);
  assert.ok(result.mixed[0].reasons.includes("Mixed model routes"));
  const apps = buildCompletionComparison([current, { ...older, actual_model: "a", client_app: "github-copilot" }], settings, {}, { clientApp: "codex", until: now });
  assert.ok(apps.mixed[0].reasons.includes("Mixed apps")); assert.equal(apps.mixed[0].requests, 2);
  assert.equal(buildCompletionComparison([older], settings, {}, { since: now - 1000 }).completed, 0);
});

test("missing token or cost data cannot lower a group statistic; unknown routes stay separate", () => {
  const incomplete = row("incomplete", { usage: { input_tokens: null, cached_input_tokens: null, output_tokens: null, reasoning_output_tokens: null } });
  const result = buildCompletionComparison([row(), row("incomplete"), incomplete,
    row("unknown", { actual_model: null }), row("unknown-app", { client_app: "unknown" })], settings, {}, { until: now });
  const group = result.cohorts[0];
  assert.equal(group.sessions, 2); assert.equal(group.metrics.calls.median, 1.5);
  assert.equal(group.metrics.input_tokens.count, 1); assert.equal(group.metrics.input_tokens.median, 1000);
  assert.equal(group.metrics.cost.count, 1); assert.equal(result.mixed.length, 2);
  const free = buildCompletionComparison([row()], { ...settings, rates: [{ ...settings.rates[0], input: 0, cached: 0, output: 0 }] }, {}, { until: now });
  assert.equal(free.cohorts[0].metrics.cost.median, 0); assert.equal(free.cohorts[0].metrics.cost.count, 1);
});

test("comparison renderer escapes cohort and session labels and handles empty samples", () => {
  for (const rows of [[], [row('<img src=x onerror="alert(1)">')], [row("mixed", { actual_model: null })]]) {
    const data = { ...buildCompletionComparison(rows, settings, {}, { until: now }), currency: "USD" };
    const html = renderCompletionComparison(data);
    assert.doesNotMatch(html, /<img|NaN|Infinity|undefined/);
  }
  const result = buildCompletionComparison([row()], settings, {}, { until: now, category: '<script>' });
  const html = renderCompletionComparison({ ...result, currency: "USD" });
  assert.match(html, /selected>&lt;script&gt;/); assert.doesNotMatch(html, /<script>/);
});

test("comparison API uses all collected session calls, respects filters and serves its module", async t => {
  const key = randomUUID(), records = [row(key), row(key, { time: now - 86400000, actual_model: "b" })];
  const server = createDashboardServer({
    store: { get: () => settings, rows: (since = 0) => records.filter(r => r.time >= since), annotations: () => ({}) },
    sessions: { refresh: async () => {}, enrich: r => r }, journal: {}, pricing: { snapshot: () => ({ rates: [] }) }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const result = await fetch(`${base}/api/comparison?range=1h&model=${encodeURIComponent(modelKey(records[0]))}`).then(r => r.json());
  assert.equal(result.mixed[0].requests, 2); assert.equal(result.comparable, 0);
  assert.equal((await fetch(`${base}/api/comparison?range=invalid`)).status, 400);
  const module = await fetch(`${base}/comparison.js`); assert.equal(module.status, 200); assert.match(module.headers.get("content-type"), /javascript/);
  const blocked = await fetch(`${base}/api/comparison`, { headers: { origin: "http://other.example" } }); assert.equal(blocked.status, 403);
});
