import { estimateCostParts, inputBreakdown, modelKey } from "./metrics.js";

const valid = n => Number.isFinite(n) && n >= 0;
const sum = xs => xs.reduce((a, b) => a + b, 0);
const mean = xs => xs.length ? sum(xs) / xs.length : null;
const quantile = (xs, q) => xs.length ? [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * q) - 1)] : null;
const group = (xs, key) => {
  const groups = new Map();
  for (const x of xs) { const k = key(x); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
  return [...groups];
};
const costKeys = ["input_uncached", "input_cached", "input_write", "input_unknown", "output"];

export function buildInsights(rows, settings, now = Date.now()) {
  const all = rows.map(r => ({ r, parts: estimateCostParts(r, settings) }));
  const priced = all.filter(x => x.parts !== null);
  const cost = { count: priced.length, total: priced.length ? sum(priced.map(x => x.parts.total)) : null,
    parts: Object.fromEntries(costKeys.map(k => [k, priced.length ? sum(priced.map(x => x.parts[k])) : null])),
    cache_delta: priced.length ? sum(priced.map(x => x.parts.cache_delta)) : null };
  cost.no_cache_total = cost.total === null ? null : cost.total + cost.cache_delta;
  const failed = all.filter(x => x.r.outcome !== "completed");
  cost.non_success = { requests: failed.length, priced: failed.filter(x => x.parts).length,
    cost: failed.some(x => x.parts) ? sum(failed.filter(x => x.parts).map(x => x.parts.total)) : null };

  // Rank on known spend, with unattributed requests kept outside session rankings.
  const sessionGroups = group(all.filter(x => x.r.session_key), x => x.r.session_key);
  const sessions = sessionGroups.map(([key, xs]) => ({ key, title: xs[0].r.session_title ?? key,
    requests: xs.length, priced: xs.filter(x => x.parts).length,
    cost: xs.some(x => x.parts) ? sum(xs.filter(x => x.parts).map(x => x.parts.total)) : null }));
  sessions.sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1));
  const associated = priced.filter(x => x.r.session_key);
  const sessionSpend = { rows: sessions.slice(0, 5), sessions: sessions.length,
    associated_cost: associated.length ? sum(associated.map(x => x.parts.total)) : null,
    unattributed_cost: priced.some(x => !x.r.session_key) ? sum(priced.filter(x => !x.r.session_key).map(x => x.parts.total)) : null,
    top3_cost: sessions.some(s => s.cost !== null) ? sum(sessions.slice(0, 3).map(s => s.cost ?? 0)) : null };

  // Every bin represents consecutive observed calls, including failures and missing usage.
  // Never treat the first observed request as the actual start of the user's conversation.
  const contexts = sessionGroups.sort((a, b) => b[1].length - a[1].length).slice(0, 12).map(([key, xs]) => {
    xs.sort((a, b) => a.r.started - b.r.started || a.r.id.localeCompare(b.r.id));
    const chunk = Math.max(1, Math.ceil(xs.length / 40)), points = [];
    const describe = batch => ({ input: mean(batch.map(x => x.r.usage.input_tokens).filter(valid)),
      cost: mean(batch.filter(x => x.parts).map(x => x.parts.total)),
      input_count: batch.filter(x => valid(x.r.usage.input_tokens)).length, priced: batch.filter(x => x.parts).length });
    for (let i = 0; i < xs.length; i += chunk) {
      const batch = xs.slice(i, i + chunk);
      points.push({ first: i + 1, last: i + batch.length, ...describe(batch) });
    }
    const head = describe(xs.slice(0, 5)), tail = describe(xs.slice(-5));
    return { key, title: xs[0].r.session_title ?? key, count: xs.length, points,
      edge_calls: Math.min(5, xs.length), head, tail,
      input_growth: xs.length >= 10 && head.input_count === 5 && tail.input_count === 5 && head.input > 0 ? tail.input / head.input : null,
      cost_growth: xs.length >= 10 && head.priced === 5 && tail.priced === 5 && head.cost > 0 ? tail.cost / head.cost : null };
  });

  const durationBands = [1000, 5000, 15000, 30000, 60000, 120000, Infinity];
  const durations = durationBands.map((upper, i) => ({ min_ms: i ? durationBands[i - 1] : 0,
    max_ms: Number.isFinite(upper) ? upper : null, count: 0, completed: 0, other: 0 }));
  for (const { r } of all) if (valid(r.duration_ms)) {
    const band = durations[durationBands.findIndex(upper => r.duration_ms < upper)];
    band.count++; band[r.outcome === "completed" ? "completed" : "other"]++;
  }

  // Log-spaced density cells include every priced request with output usage. No biased point sampling.
  const scatterRows = priced.filter(x => valid(x.r.usage.output_tokens));
  const maxCost = Math.max(0.001, ...scatterRows.map(x => x.parts.total)), maxOutput = Math.max(1, ...scatterRows.map(x => x.r.usage.output_tokens));
  const logCostMax = Math.log1p(maxCost * 1000), logOutputMax = Math.log1p(maxOutput);
  const density = group(scatterRows, x => {
    const column = Math.min(17, Math.floor(Math.log1p(x.parts.total * 1000) / logCostMax * 18));
    const row = Math.min(13, Math.floor(Math.log1p(x.r.usage.output_tokens) / logOutputMax * 14));
    return `${column}:${row}`;
  }).map(([key, xs]) => { const [column, row] = key.split(":").map(Number); return { column, row, count: xs.length,
    cost_min: Math.min(...xs.map(x => x.parts.total)), cost_max: Math.max(...xs.map(x => x.parts.total)),
    output_min: Math.min(...xs.map(x => x.r.usage.output_tokens)), output_max: Math.max(...xs.map(x => x.r.usage.output_tokens)),
    duration_p50: quantile(xs.map(x => x.r.duration_ms).filter(valid), 0.5) }; });

  const models = group(all, x => modelKey(x.r)).map(([key, xs]) => ({ key, provider: xs[0].r.provider,
    actual_model: xs[0].r.actual_model, requested_model: xs[0].r.requested_model, count: xs.length,
    paired: xs.filter(x => x.parts && valid(x.r.duration_ms)).length,
    cost_p50: quantile(xs.filter(x => x.parts && valid(x.r.duration_ms)).map(x => x.parts.total), 0.5),
    duration_p50: quantile(xs.filter(x => x.parts && valid(x.r.duration_ms)).map(x => x.r.duration_ms), 0.5) }));
  const sorted = [...priced].sort((a, b) => b.parts.total - a.parts.total);
  const topCount = Math.max(1, Math.ceil(priced.length * 0.1));
  const outliers = sorted.slice(0, 8).map(x => ({ ...x.r, usage: inputBreakdown(x.r.usage), cost: x.parts.total }));
  const earliest = rows.length ? Math.min(...rows.map(r => r.time)) : now;
  const bucket = now - earliest > 2 * 86400000 ? 86400000 : 3600000;
  const reliability = group(rows, r => Math.floor(r.time / bucket) * bucket).map(([time, xs]) => {
    const counts = { completed: 0, limited: 0, aborted: 0, errors: 0, other: 0 };
    for (const r of xs) {
      const kind = r.status === 429 || r.limit_kind ? "limited" : ["client_disconnected", "cancelled"].includes(r.outcome) ? "aborted"
        : r.outcome === "completed" ? "completed" : r.outcome.endsWith("error") || r.outcome === "stream_interrupted" ? "errors" : "other";
      counts[kind]++;
    }
    return { time, count: xs.length, ...counts };
  }).sort((a, b) => a.time - b.time);
  return { cost, session_spend: sessionSpend, contexts, durations, models,
    density: { count: scatterRows.length, max_cost: maxCost, max_output: maxOutput, cells: density }, outliers, reliability, bucket,
    concentration: { count: priced.length ? topCount : 0, cost: priced.length ? sum(sorted.slice(0, topCount).map(x => x.parts.total)) : null } };
}
