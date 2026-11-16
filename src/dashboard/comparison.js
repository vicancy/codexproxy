import { modelKey, summarize } from "./metrics.js";

function distribution(values) {
  if (!values.length) return { count: 0, median: null, mean: null, min: null, max: null };
  const sorted = values.toSorted((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return { count: sorted.length, median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    mean: sorted.reduce((a, b) => a + b, 0) / sorted.length, min: sorted[0], max: sorted.at(-1) };
}
const unique = values => [...new Set(values)].sort();

// Select sessions using the active-period / route filters, then keep ALL their
// collected calls. Filtering requests first would make mixed sessions look pure
// and would undercount tasks spanning the start of the selected time window.
export function buildCompletionComparison(rows, settings, annotations = {}, {
  since = 0, until = Date.now(), clientApp = "", provider = "", model = "", category = null
} = {}) {
  const grouped = new Map();
  for (const row of rows) if (row.session_key && row.time <= until) {
    if (!grouped.has(row.session_key)) grouped.set(row.session_key, []);
    grouped.get(row.session_key).push(row);
  }
  let incomplete = 0;
  const completed = [];
  for (const [key, rs] of grouped) {
    if (!rs.some(r => r.time >= since && (!clientApp || r.client_app === clientApp) &&
      (!provider || r.provider === provider) && (!model || modelKey(r) === model))) continue;
    const annotation = annotations[key];
    const manual = annotation?.outcome && annotation.outcome !== "unrated";
    const outcome = manual ? annotation.outcome : rs[0].session_archived ? "resolved" : "unrated";
    if (outcome !== "resolved") { if (category === null || (annotation?.category ?? "") === category) incomplete++; continue; }
    const apps = unique(rs.map(r => r.client_app ?? "unknown"));
    const providers = unique(rs.map(r => r.provider));
    const models = [...new Map(rs.map(r => [modelKey(r), { key: modelKey(r), provider: r.provider,
      actual_model: r.actual_model, requested_model: r.actual_model ? null : r.requested_model }])).values()].sort((a, b) => a.key.localeCompare(b.key));
    const reasons = [];
    if (apps.length > 1) reasons.push("Mixed apps");
    if (providers.length > 1) reasons.push("Mixed upstreams");
    if (models.length > 1) reasons.push("Mixed model routes");
    if (apps.includes("unknown")) reasons.push("Unknown app");
    if (providers.includes("unknown")) reasons.push("Unknown upstream");
    if (models.some(m => !m.actual_model)) reasons.push("Unconfirmed model");
    completed.push({ key, title: rs[0].session_title ?? key, category: annotation?.category ?? "", apps, providers, models, reasons,
      completion_source: manual ? "manual" : "archive", ...summarize(rs, settings) });
  }
  const categories = unique(completed.map(s => s.category));
  const selected = completed.filter(s => category === null || s.category === category);
  const pure = selected.filter(s => !s.reasons.length), mixed = selected.filter(s => s.reasons.length);
  const cohorts = new Map();
  for (const s of pure) {
    const key = JSON.stringify([s.apps[0], s.models[0].key, s.category]);
    if (!cohorts.has(key)) cohorts.set(key, []);
    cohorts.get(key).push(s);
  }
  const metrics = ss => Object.fromEntries([
    ["calls", ss.map(s => s.requests)],
    ...["input_tokens", "uncached_input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"].map(k =>
      [k, ss.filter(s => s.tokens[k].count === s.requests).map(s => s.tokens[k].value)]),
    ["cost", ss.filter(s => s.priced_count === s.requests).map(s => s.cost)]
  ].map(([key, values]) => [key, distribution(values)]));
  return { since, until, categories, selected_category: category,
    completed: selected.length, not_completed: incomplete, comparable: pure.length,
    archive_completed: selected.filter(s => s.completion_source === "archive").length,
    manual_completed: selected.filter(s => s.completion_source === "manual").length,
    unlabeled: selected.filter(s => !s.category).length,
    cohorts: [...cohorts].map(([key, ss]) => ({ key, client_app: ss[0].apps[0], provider: ss[0].providers[0], model: ss[0].models[0].actual_model,
      category: ss[0].category, sessions: ss.length, metrics: metrics(ss), members: ss.map(s => ({ key: s.key, title: s.title, requests: s.requests })) }))
      .sort((a, b) => a.category.localeCompare(b.category) || b.sessions - a.sessions || a.key.localeCompare(b.key)),
    mixed: mixed.sort((a, b) => b.requests - a.requests)
  };
}
