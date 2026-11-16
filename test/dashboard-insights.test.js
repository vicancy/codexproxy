import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRecord, estimateCostParts, aggregate } from "../src/dashboard/metrics.js";
import { buildInsights } from "../src/dashboard/insights.js";
import { renderInsights, renderModelChart } from "../dashboard/insights.js";

const settings = { currency: "USD", rates: [{ provider: "test", model: "model", input: 10, cached: 1, output: 20 }] };
const start = Date.parse("2026-10-19T00:00:00Z");
function row(n, { usage, ...extra } = {}) {
  return { ...normalizeRecord({ request_id: `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`,
    event: "request.completed", method: "POST", path: "/openai/v1/responses", provider: "test", outcome: "completed",
    timestamp: new Date(start + n * 1000).toISOString(), started_at: new Date(start + n * 1000).toISOString(), duration_ms: 1000,
    response: { model: "model", usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, ...usage } } }), ...extra };
}
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("cost insights reconcile components and a same-request no-cache counterfactual without inventing unknown spend", () => {
  const a = row(1), unknown = row(2, { usage: { output_tokens: null }, outcome: "http_error" });
  const parts = estimateCostParts(a, settings);
  near(parts.input_uncached, 0.002); near(parts.input_cached, 0.0008); near(parts.output, 0.002);
  near(parts.cache_delta, 0.0072);
  const result = buildInsights([a, unknown], settings, start + 10000);
  near(Object.values(result.cost.parts).reduce((a, b) => a + b, 0), result.cost.total);
  near(result.cost.no_cache_total, 0.012);
  assert.equal(result.cost.count, 1); assert.equal(result.cost.non_success.requests, 1);
  assert.equal(result.cost.non_success.priced, 0); assert.equal(result.cost.non_success.cost, null);
  const equalRate = { ...settings, rates: [{ ...settings.rates[0], cached: 10 }] };
  const missingCache = estimateCostParts(row(3, { usage: { cached_input_tokens: null } }), equalRate);
  near(missingCache.input_unknown, 0.01); assert.equal(missingCache.input_uncached, 0); assert.equal(missingCache.cache_delta, 0);
  const empty = buildInsights([unknown], settings);
  assert.equal(empty.cost.total, null); assert.equal(empty.cost.cache_delta, null);
});

test("session spend keeps unattributed cost separate and context bins cover every observed call", () => {
  const records = Array.from({ length: 81 }, (_, i) => row(i + 1, { session_key: "session:one", session_title: "Example", usage: { input_tokens: (i + 1) * 100, cached_input_tokens: 0 } }));
  const all = records.concat(row(82));
  const result = buildInsights(all, settings, start + 100000);
  const c = result.contexts[0];
  assert.equal(c.count, 81); assert.ok(c.points.length <= 40);
  assert.equal(c.points[0].first, 1); assert.equal(c.points.at(-1).last, 81);
  assert.equal(c.points.reduce((n, p) => n + p.input_count, 0), 81);
  assert.equal(c.head.input, 300); assert.equal(c.tail.input, 7900); near(c.input_growth, 7900 / 300);
  assert.equal(result.session_spend.sessions, 1);
  near(result.session_spend.associated_cost + result.session_spend.unattributed_cost, result.cost.total);
  records[0].usage.input_tokens = null;
  assert.equal(buildInsights(records, settings).contexts[0].input_growth, null);
});

test("density accounts for every valid request, supports zero cost/output, and pairs model comparison samples", () => {
  const records = Array.from({ length: 500 }, (_, i) => row(i + 1, { usage: { output_tokens: i * 11 } }));
  records.push(row(501, { usage: { output_tokens: null } }));
  const result = buildInsights(records, settings);
  assert.equal(result.density.count, 500);
  assert.equal(result.density.cells.reduce((n, c) => n + c.count, 0), 500);
  assert.ok(result.density.cells.length <= 18 * 14);
  assert.equal(result.concentration.count, 50);
  assert.equal(result.outliers.length, 8); assert.ok(result.outliers[0].cost >= result.outliers.at(-1).cost);
  const free = buildInsights([row(502, { usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } })], settings);
  assert.equal(free.cost.total, 0); assert.equal(free.density.cells[0].count, 1);
  const paired = buildInsights([row(1), row(2, { duration_ms: null, usage: { output_tokens: 1000000 } })], settings);
  assert.equal(paired.models[0].paired, 1); assert.equal(paired.models[0].cost_p50, 0.0048);
});

test("latency bands and reliability outcomes are exhaustive, disjoint and retain hour gaps", () => {
  const records = [row(1, { duration_ms: 999 }), row(2, { duration_ms: 1000, outcome: "response_error", status: 429 }),
    row(3, { duration_ms: 30000, outcome: "client_disconnected" }), row(4, { duration_ms: 120000, outcome: "stream_interrupted" }),
    row(5, { duration_ms: null, outcome: "incomplete", time: start + 4 * 3600000 })];
  const result = buildInsights(records, settings, start + 5 * 3600000);
  assert.equal(result.durations.reduce((n, b) => n + b.count, 0), 4);
  assert.equal(result.durations[0].count, 1); assert.equal(result.durations[1].count, 1);
  assert.equal(result.durations[4].count, 1); assert.equal(result.durations[6].count, 1);
  assert.equal(result.reliability.length, 2); assert.equal(result.reliability[1].time - result.reliability[0].time, 4 * 3600000);
  for (const b of result.reliability) assert.equal(b.completed + b.limited + b.errors + b.aborted + b.other, b.count);
  assert.equal(result.reliability[0].limited, 1); assert.equal(result.reliability[0].errors, 1);
});

test("insight chart rendering handles empty data, keeps labels safe, and shows sample limitations", () => {
  const records = [row(1, { session_key: "session:one", session_title: '<img src=x onerror="x">' })];
  const d = { ...aggregate(records, settings), insights: buildInsights(records, settings), settings };
  const html = renderInsights(d);
  assert.doesNotMatch(html, /<img|NaN|Infinity/); assert.match(html, /&lt;img/); assert.match(html, /Insufficient data/);
  assert.match(renderModelChart(d), /small sample/);
  assert.match(html, /no sampling/);
  const empty = { ...aggregate([], settings), insights: buildInsights([], settings), settings };
  assert.doesNotMatch(renderInsights(empty), /NaN|Infinity/);
});
