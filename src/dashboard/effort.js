import { inputBreakdown, modelKey, summarize } from "./metrics.js";

const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const rank = value => levels.includes(value) ? levels.indexOf(value) : levels.length;

// Use the forwarded setting, never the requested setting: proxy rules can change it.
export function buildEffortComparison(rows, settings) {
  const groups = new Map();
  for (const row of rows) {
    const effort = levels.includes(row.effort) ? row.effort : null;
    const key = JSON.stringify([row.client_app ?? "unknown", modelKey(row), effort]);
    if (!groups.has(key)) groups.set(key, { key, effort, rows: [] });
    groups.get(key).rows.push(row);
  }
  const cohorts = [...groups.values()].map(({ key, effort, rows: rs }) => {
    const summary = summarize(rs, settings);
    const tokens = Object.fromEntries(["input_tokens", "uncached_input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"]
      .map(field => {
        const values = rs.map(r => inputBreakdown(r.usage)[field]).filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
        const middle = Math.floor(values.length / 2), total = summary.tokens[field];
        return [field, { ...total, mean: total.count ? total.value / total.count : null,
          median: !values.length ? null : values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2 }];
      }));
    return { key, effort, client_app: rs[0].client_app ?? "unknown", provider: rs[0].provider,
      actual_model: rs[0].actual_model, requested_model: rs[0].actual_model ? null : rs[0].requested_model,
      ...summary, tokens, mean_cost: summary.priced_count ? summary.cost / summary.priced_count : null };
  }).sort((a, b) => modelKey(a).localeCompare(modelKey(b)) || a.client_app.localeCompare(b.client_app) || rank(a.effort) - rank(b.effort));
  return { requests: rows.length, known_effort: cohorts.filter(c => c.effort !== null).reduce((n, c) => n + c.requests, 0), cohorts };
}
