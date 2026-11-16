import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createPublicPricing, githubCopilotPricingUrl, parsePublicPrice, publicPriceSnapshot } from "../src/dashboard/pricing.js";
import { estimateCost, validateRates, aggregate, normalizeRecord } from "../src/dashboard/metrics.js";
import { openStore } from "../src/dashboard/store.js";
import { createDashboardServer } from "../src/dashboard/server.js";
import { createSessionIndex } from "../src/dashboard/sessions.js";

const page = (model, input = 10) => `<h1>${model}</h1><div>Batch Input $5 Output $25</div>
  <h2>Pricing</h2><p>Pricing is based on tokens. See the pricing page.</p><div>Text tokens</div>
  <div>Per 1M tokens</div><div>Input</div><b>$${input}</b><div>Cached input</div><b>$1.00</b>
  <div>Cache writes</div><b>$12.50</b><div>Output</div><b>$50.00</b>
  <p>Prompts with more than 272K input tokens are priced at 2x input and cache rates and 1.5x output for the full request.</p>
  <p>Fast mode is priced at 2x the applicable rates.</p><h2>Modalities</h2><p>Fast Input $20 Output $100</p>`;
const githubHeader = "<tr><th>Model</th><th>Release status</th><th>Category</th><th>Tier</th><th>Threshold (input tokens)</th><th>Input</th><th>Cached input</th><th>Cache write</th><th>Output</th></tr>";
const githubRow = (name, tier, threshold, prices) => `<tr><td>${name}</td><td>GA</td><td>Powerful</td><td>${tier}</td><td>${threshold}</td>${prices.map(p => `<td style="text-align:right">$${p}</td>`).join("")}</tr>`;
const githubPage = (rows = [githubRow("Claude Opus 5.5", "Default", "Not applicable", ["4.00", "0.20", "5.00", "20.00"])], header = githubHeader) =>
  `<h2>OpenAI</h2><table><thead>${githubHeader}</thead><tbody>${githubRow("GPT-6 Astra", "Default", "&le; 272K", ["10.00", "1.00", "12.50", "50.00"])}</tbody></table>
  <h2>Anthropic</h2><table><thead>${header}</thead><tbody>${githubRow("Claude Opus 5", "Default", "Not applicable", ["5.00", "0.50", "6.25", "25.00"])}${rows.join("")}</tbody></table>`;
const sourcePage = (url, input) => url === githubCopilotPricingUrl ? githubPage() : page(url.split("/").at(-1), input);
const usage = { input_tokens: 1000000, cached_input_tokens: 800000, cache_write_input_tokens: 0, output_tokens: 1000 };
const row = { provider: "unknown", actual_model: "gpt-6-astra", usage };
const settings = { currency: "USD", rates: [], public_prices: true, public_pricing: { rates: publicPriceSnapshot } };

test("public pricing selects only the standard model card, validating all prices and long-context rules", () => {
  const rate = parsePublicPrice(page("gpt-6-astra"), "gpt-6-astra");
  assert.equal(rate.input, 10); assert.equal(rate.cached, 1); assert.equal(rate.cache_write, 12.5); assert.equal(rate.output, 50);
  assert.deepEqual(rate.long_context, { threshold: 272000, input_multiplier: 2, output_multiplier: 1.5 });
  for (const html of [page("gpt-6-luna"), page("gpt-6-astra").replace("272K", "unknown"), page("gpt-6-astra").replace("$50.00", "$NaN"), "Batch Input $5 Output $25"])
    assert.throws(() => parsePublicPrice(html, "gpt-6-astra"));
  assert.throws(() => parsePublicPrice(page("unlisted"), "unlisted"));
});

test("GitHub Copilot Claude pricing reads one verified table row without a long-context tier", () => {
  assert.deepEqual(parsePublicPrice(githubPage(), "claude-opus-5-5"), { model: "claude-opus-5-5", label: "Claude Opus 5.5",
    input: 4, cached: 0.2, cache_write: 5, output: 20, source: githubCopilotPricingUrl, long_context: null });
  const tiered = [githubRow("Claude Opus 5.5", "Default", "&le; 200K", ["4.00", "0.20", "5.00", "20.00"]),
    githubRow("Claude Opus 5.5", "Long context", "&gt; 200K", ["8.00", "0.40", "10.00", "30.00"])];
  const reordered = githubHeader.replace("<th>Input</th><th>Cached input</th>", "<th>Cached input</th><th>Input</th>");
  for (const html of [githubPage(tiered), githubPage(undefined, reordered), githubPage([]),
    githubPage([githubRow("Claude Opus 5.5", "Default", "Not applicable", ["4.00", "0.20", "NaN", "20.00"])])])
    assert.throws(() => parsePublicPrice(html, "claude-opus-5-5"));
});

test("Claude public cost prices cache writes at one rate across the 1M context window", () => {
  const claude = { provider: "github-copilot", actual_model: "claude-opus-5-5",
    usage: { input_tokens: 700000, cached_input_tokens: 650000, cache_write_input_tokens: 49000, output_tokens: 2000 } };
  assert.ok(Math.abs(estimateCost(claude, settings) - 0.419) < 1e-12);
  const small = { ...claude, usage: { input_tokens: 70000, cached_input_tokens: 65000, cache_write_input_tokens: 4900, output_tokens: 200 } };
  assert.ok(Math.abs(estimateCost(small, settings) * 10 - estimateCost(claude, settings)) < 1e-12);
  assert.equal(estimateCost({ ...claude, actual_model: null, requested_model: "claude-opus-5.5" }, settings), null);
});

test("manual rates may define an optional cache-write price", () => {
  const claude = { provider: "github-copilot", actual_model: "claude-opus-5-5",
    usage: { input_tokens: 1000, cached_input_tokens: 500, cache_write_input_tokens: 400, output_tokens: 10 } };
  const rate = { provider: "github-copilot", model: "claude-opus-5-5", input: 1, cached: 0.1, output: 2 };
  const manual = { currency: "AUD", public_prices: false, rates: [{ ...rate, cache_write: 1.5 }] };
  assert.deepEqual(validateRates(manual).rates, [{ ...rate, cache_write: 1.5 }]);
  assert.deepEqual(validateRates({ ...manual, rates: [{ ...rate, cache_write: null }] }).rates, [rate]);
  for (const cache_write of [-1, 1000001, "1"]) assert.throws(() => validateRates({ ...manual, rates: [{ ...rate, cache_write }] }));
  assert.ok(Math.abs(estimateCost(claude, manual) - (100 * 1 + 500 * 0.1 + 400 * 1.5 + 10 * 2) / 1e6) < 1e-15);
  assert.equal(estimateCost(claude, { ...manual, rates: [rate] }), null);
});

test("public cost uses exact returned model across providers, cache subsets and full-request long context", () => {
  assert.equal(estimateCost(row, settings), 5.675);
  const short = { ...row, usage: { ...usage, input_tokens: 272000, cached_input_tokens: 200000 } };
  assert.equal(estimateCost(short, settings), 0.97);
  assert.equal(estimateCost({ ...short, usage: { ...short.usage, input_tokens: 272001 } }, settings), 1.91502);
  assert.equal(estimateCost({ ...short, usage: { ...short.usage, cache_write_input_tokens: 10000 } }, settings), 0.995);
  assert.equal(estimateCost({ ...short, usage: { ...short.usage, cache_write_input_tokens: 80000 } }, settings), null);
  assert.equal(estimateCost({ ...row, actual_model: null, requested_model: "gpt-6-astra" }, settings), null);
  assert.equal(estimateCost({ ...row, actual_model: "gpt-6-astra-custom" }, settings), null);
  assert.equal(estimateCost({ ...row, usage: { ...usage, cached_input_tokens: null } }, settings), null);
  assert.equal(estimateCost(row, { ...settings, currency: "AUD" }), null);
  assert.equal(estimateCost(row, { ...settings, public_prices: false }), null);
  const manual = { ...settings, rates: [{ provider: "unknown", model: "gpt-6-astra", input: 1, cached: 1, output: 1 }] };
  assert.equal(estimateCost(row, manual), 1.001);
  assert.equal(estimateCost({ ...row, provider: "github-copilot" }, manual), 5.675);
  assert.throws(() => validateRates({ ...settings, currency: "CNY" }));
  assert.throws(() => validateRates({ ...settings, public_prices: "true" }));
  assert.deepEqual(validateRates(settings), { currency: "USD", public_prices: true, rates: [] });
});

test("automatic public prices persist, coalesce refreshes, throttle updates and retain last good rates on failures", async t => {
  const store = openStore(":memory:"); t.after(() => store.close());
  let calls = 0, fail = false, time = Date.parse("2026-10-19T12:00:00Z");
  const fetcher = async (url, options) => {
    calls++; assert.equal(options.redirect, "error");
    assert.ok(url === githubCopilotPricingUrl || /^https:\/\/developers\.openai\.com\/api\/docs\/models\/gpt-6/.test(url));
    if (fail) throw new Error("private exception details must not reach the browser");
    return new Response(sourcePage(url, 11));
  };
  const pricing = createPublicPricing(store, { fetcher, now: () => time });
  assert.equal(pricing.snapshot().rates[0].origin, "bundled");
  const [a, b] = await Promise.all([pricing.refresh(), pricing.refresh()]);
  assert.equal(calls, 4); assert.deepEqual(a, b); assert.equal(a.error, null); assert.equal(a.rates[0].input, 11);
  assert.equal(a.rates.find(r => r.model === "claude-opus-5-5").origin, "live");
  await pricing.refresh({ force: true }); assert.equal(calls, 4);
  const cached = createPublicPricing(store, { fetcher, now: () => time });
  assert.equal(cached.snapshot().rates[0].input, 11); assert.equal(cached.snapshot().rates[0].origin, "cached");
  fail = true; time += 86400001;
  const offline = await cached.refresh();
  assert.equal(calls, 8); assert.equal(offline.rates[0].input, 11);
  assert.equal(offline.rates[0].updated_at, a.rates[0].updated_at);
  assert.match(offline.error, /keeping previous prices/); assert.doesNotMatch(offline.error, /private/);
  fail = false; time += 60001; await cached.refresh({ force: true }); assert.equal(calls, 12);
  assert.equal(cached.snapshot().error, null);
  cached.stop(); time += 86400001; await cached.refresh(); assert.equal(calls, 12);
});

test("empty existing settings automatically price history and expose a same-origin refresh API", async t => {
  const store = openStore(":memory:"); store.set("settings", { currency: "USD", rates: [] });
  const r = { event: "request.completed", method: "POST", path: "/openai/v1/responses", request_id: "00000000-0000-0000-0000-000000000001",
    timestamp: new Date().toISOString(), response: { model: "gpt-6-astra", usage } };
  store.ingest(r);
  let fetches = 0;
  const pricing = createPublicPricing(store, { fetcher: async url => { fetches++; return new Response(sourcePage(url)); } });
  const server = createDashboardServer({ store, pricing, sessions: createSessionIndex(null), journal: { status: {} } });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { pricing.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); store.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const data = await (await fetch(base + "/api/data")).json();
  assert.equal(data.summary.cost, 5.675); assert.equal(data.timeline[0].cost, data.summary.cost);
  assert.equal(data.settings.public_prices, true); assert.equal(fetches, 0);
  const refresh = (headers = {}) => fetch(base + "/api/prices/refresh", { method: "POST", headers });
  assert.equal((await refresh()).status, 403);
  assert.equal((await refresh({ "content-type": "application/json", "x-dashboard-request": "1", Origin: "https://evil.example" })).status, 403);
  assert.equal(fetches, 0);
  const result = await refresh({ "content-type": "application/json", "x-dashboard-request": "1" });
  const refreshed = await result.json();
  assert.equal(result.status, 200); assert.equal(refreshed.rates[0].origin, "live"); assert.equal(refreshed.error, null); assert.equal(fetches, 4);
  const total = aggregate([normalizeRecord(r)], settings);
  assert.equal(total.models[0].cost, total.summary.cost);
});
