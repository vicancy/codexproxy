// All aggregates retain field coverage. An absent upstream counter is never zero.
export const tokenFields = ["input_tokens", "uncached_input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens"];
const number = x => Number.isFinite(x) && x >= 0 ? x : null;
const text = x => typeof x === "string" ? x.slice(0, 200) : null;
const uuid = x => typeof x === "string" && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(x) ? x.toLowerCase() : null;
export const modelKey = r => JSON.stringify([r.provider, r.actual_model, r.actual_model ? null : r.requested_model]);
export function attribution(r) {
  const provider = text(r.provider)?.trim();
  // Before provider logging existed, this proxy only routed to Azure. Apply the
  // same compatibility rule to raw journal events and previously stored rows.
  const legacy = !r.provider_source && (!provider || provider === "unknown");
  const client = ["codex", "github-copilot"].includes(r.client_app) ? r.client_app : "unknown";
  const sources = ["explicit_header", "originator", "user_agent", "editor_plugin", "session_metadata"];
  return { provider: legacy ? "azure" : provider || "unknown",
    provider_source: legacy || r.provider_source === "legacy_default" ? "legacy_default" : "recorded",
    client_app: client, client_app_source: client !== "unknown" && sources.includes(r.client_app_source) ? r.client_app_source : "unknown" };
}
export function inputBreakdown(usage) {
  const input = number(usage.input_tokens), cached = number(usage.cached_input_tokens);
  return { ...usage, uncached_input_tokens: input !== null && cached !== null && cached <= input ? input - cached : null };
}

export function normalizeRecord(r) {
  if (r?.event !== "request.completed" || r.method !== "POST" ||
    !["/openai/v1/responses", "/openai/v1/chat/completions"].includes(r.path) || !uuid(r.request_id)) return null;
  const time = Date.parse(r.timestamp ?? r.started_at);
  if (!Number.isFinite(time)) return null;
  const usage = Object.fromEntries(tokenFields.map(k => [k, number(r.response?.usage?.[k])]));
  if (usage.cached_input_tokens > usage.input_tokens && usage.input_tokens !== null) usage.cached_input_tokens = null;
  const cacheKey = r.request?.conversation_key_sha256;
  return {
    id: uuid(r.request_id), time, started: Date.parse(r.started_at) || time,
    session_id: uuid(r.client_session_id), client_request_id: uuid(r.client_request_id),
    cache_key: typeof cacheKey === "string" && /^[a-f\d]{64}$/.test(cacheKey) ? cacheKey : null,
    ...attribution(r), transport: text(r.transport) ?? "unknown",
    requested_model: text(r.request?.model), actual_model: text(r.response?.model),
    effort: text(r.request?.reasoning_effort), requested_effort: text(r.request?.requested_reasoning_effort),
    outcome: text(r.outcome) ?? "unknown",
    status: number(r.client_status_code ?? r.response?.status_code), duration_ms: number(r.duration_ms),
    first_byte_ms: number(r.response?.first_byte_ms), first_text_ms: number(r.response?.first_text_ms),
    tool_calls: number(r.response?.tool_calls), usage: inputBreakdown(usage),
    error_code: text(r.response?.error?.code), limit_kind: text(r.response?.error?.limit_kind)
  };
}

export function validateRates(value) {
  if (!value || !Array.isArray(value.rates) || value.rates.length > 200) throw new Error("Configure at most 200 price entries");
  const seen = new Set();
  const rates = value.rates.map(r => {
    if (!r || typeof r.provider !== "string" || typeof r.model !== "string" ||
      !/^[\w.\/: -]{1,160}$/.test(r.provider) || !/^[\w.\/: -]{1,160}$/.test(r.model)) throw new Error("Invalid provider or model name");
    const key = JSON.stringify([r.provider, r.model]);
    if (seen.has(key)) throw new Error("Each provider / model pair can have only one rate");
    seen.add(key);
    const rate = { provider: r.provider, model: r.model };
    for (const field of ["input", "cached", "output"]) {
      if (number(r[field]) === null || r[field] > 1000000) throw new Error("Rates must be non-negative numbers per million tokens");
      rate[field] = r[field];
    }
    // Optional: without a cache-write rate, calls that report cache writes remain unpriced.
    if (r.cache_write !== undefined && r.cache_write !== null) {
      if (number(r.cache_write) === null || r.cache_write > 1000000) throw new Error("Rates must be non-negative numbers per million tokens");
      rate.cache_write = r.cache_write;
    }
    return rate;
  });
  if (!["USD", "AUD", "CNY", "EUR"].includes(value.currency)) throw new Error("Unsupported currency");
  if (value.public_prices !== undefined && typeof value.public_prices !== "boolean") throw new Error("Invalid public pricing setting");
  if (value.public_prices && value.currency !== "USD") throw new Error("Public prices use USD. For another currency, disable public pricing and set manual rates.");
  return { currency: value.currency, rates, ...(value.public_prices === undefined ? {} : { public_prices: value.public_prices }) };
}

export function estimateCostParts(r, settings) {
  // Match the confirmed returned model only; requested aliases can route elsewhere.
  const manual = settings.rates.find(p => p.provider === r.provider && p.model === r.actual_model);
  const rate = manual ?? (settings.public_prices && settings.currency === "USD"
    ? settings.public_pricing?.rates.find(p => p.model === r.actual_model) : null);
  const u = r.usage;
  if (!rate || u.input_tokens === null || u.output_tokens === null) return null;
  if (u.cached_input_tokens === null && rate.input !== rate.cached) return null;
  const cached = u.cached_input_tokens ?? 0, writes = u.cache_write_input_tokens ?? 0;
  if (cached + writes > u.input_tokens || (writes > 0 && rate.cache_write === undefined)) return null;
  const tier = rate.long_context;
  const long = tier && u.input_tokens > tier.threshold;
  const inputMultiplier = long ? tier.input_multiplier : 1, outputMultiplier = long ? tier.output_multiplier : 1;
  const regular = (u.input_tokens - cached - writes) * rate.input * inputMultiplier;
  const cachedCost = cached * rate.cached * inputMultiplier, writeCost = writes * (rate.cache_write ?? 0) * inputMultiplier;
  const outputCost = u.output_tokens * rate.output * outputMultiplier;
  return { input_uncached: u.cached_input_tokens === null ? 0 : regular / 1e6,
    input_unknown: u.cached_input_tokens === null ? regular / 1e6 : 0,
    input_cached: cachedCost / 1e6, input_write: writeCost / 1e6, output: outputCost / 1e6,
    cache_delta: cached * (rate.input - rate.cached) * inputMultiplier / 1e6,
    total: (((u.input_tokens - cached - writes) * rate.input + cached * rate.cached + writes * (rate.cache_write ?? 0)) * inputMultiplier
      + u.output_tokens * rate.output * outputMultiplier) / 1e6 };
}
export function estimateCost(r, settings) { return estimateCostParts(r, settings)?.total ?? null; }

function percentile(values, fraction) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return values[Math.max(0, Math.ceil(values.length * fraction) - 1)];
}
const mean = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
export function summarize(rows, settings) {
  const usages = rows.map(r => inputBreakdown(r.usage));
  const tokens = Object.fromEntries(tokenFields.map(k => {
    const values = usages.map(u => u[k]).filter(v => number(v) !== null);
    return [k, { value: values.length ? values.reduce((a, b) => a + b, 0) : null, count: values.length }];
  }));
  const costs = rows.map(r => estimateCost(r, settings)).filter(x => x !== null);
  const durations = rows.map(r => r.duration_ms).filter(x => x !== null);
  const texts = rows.map(r => r.first_text_ms).filter(x => x !== null);
  const bytes = rows.map(r => r.first_byte_ms).filter(x => x !== null);
  const cacheRows = rows.filter(r => number(r.usage.input_tokens) !== null && number(r.usage.cached_input_tokens) !== null && r.usage.cached_input_tokens <= r.usage.input_tokens);
  const cacheDenominator = cacheRows.reduce((n, r) => n + r.usage.input_tokens, 0);
  const cachedTokens = cacheRows.reduce((n, r) => n + r.usage.cached_input_tokens, 0);
  const ids = rows.map(r => r.client_request_id).filter(Boolean);
  const throughput = rows.filter(r => r.duration_ms > 0 && r.usage.output_tokens !== null)
    .map(r => r.usage.output_tokens / (r.duration_ms / 1000));
  return {
    requests: rows.length, completed: rows.filter(r => r.outcome === "completed").length,
    errors: rows.filter(r => r.outcome.endsWith("error") || r.outcome === "stream_interrupted").length,
    limited: rows.filter(r => r.status === 429 || r.limit_kind).length,
    aborted: rows.filter(r => ["client_disconnected", "cancelled"].includes(r.outcome)).length,
    incomplete: rows.filter(r => r.outcome === "incomplete").length,
    usage_count: rows.filter(r => r.usage.input_tokens !== null && r.usage.output_tokens !== null).length,
    model_count: rows.filter(r => r.actual_model).length,
    session_count: rows.filter(r => r.session_key).length,
    reused_client_request_ids: ids.length - new Set(ids).size, correlated_requests: ids.length,
    tokens, cost: costs.length ? costs.reduce((a, b) => a + b, 0) : null, priced_count: costs.length,
    input_breakdown: { cached: cacheRows.length ? cachedTokens : null, uncached: cacheRows.length ? cacheDenominator - cachedTokens : null,
      unclassified: tokens.input_tokens.value === null ? null : tokens.input_tokens.value - cacheDenominator, count: cacheRows.length },
    cache_ratio: cacheDenominator ? cachedTokens / cacheDenominator : null,
    cache_count: cacheRows.length,
    duration_p50: percentile(durations, 0.5), duration_p95: percentile(durations, 0.95), duration_count: durations.length,
    first_text_p50: percentile(texts, 0.5), first_text_p95: percentile(texts, 0.95), first_text_count: texts.length,
    first_byte_p50: percentile(bytes, 0.5), throughput_p50: percentile(throughput, 0.5)
  };
}

function group(rows, key) {
  const map = new Map();
  for (const row of rows) { const k = key(row); if (!map.has(k)) map.set(k, []); map.get(k).push(row); }
  return [...map];
}
// Evidence for investigation, not a score for waste or task quality.
export function diagnoseSession(rows, settings, { requests = false } = {}) {
  const priced = rows.map(row => ({ row, parts: estimateCostParts(row, settings) })).filter(r => r.parts !== null);
  const parts = Object.fromEntries(["input_uncached", "input_cached", "input_write", "input_unknown", "output", "total"]
    .map(key => [key, priced.length ? priced.reduce((n, r) => n + r.parts[key], 0) : null]));
  const inputs = rows.map(r => r.usage.input_tokens).filter(v => number(v) !== null);
  const unsuccessful = rows.filter(r => r.outcome !== "completed");
  const unsuccessfulPriced = priced.filter(r => r.row.outcome !== "completed");
  const result = { parts, priced_count: priced.length,
    average_cost: priced.length ? parts.total / priced.length : null,
    average_input: inputs.length ? inputs.reduce((a, b) => a + b, 0) / inputs.length : null,
    input_samples: inputs.length, max_input: inputs.length ? Math.max(...inputs) : null,
    unsuccessful: { count: unsuccessful.length, priced_count: unsuccessfulPriced.length,
      cost: unsuccessfulPriced.length ? unsuccessfulPriced.reduce((n, r) => n + r.parts.total, 0) : unsuccessful.length ? null : 0 } };
  if (requests) result.expensive_requests = priced.sort((a, b) => b.parts.total - a.parts.total || a.row.started - b.row.started)
    .slice(0, 5).map(r => ({ ...r.row, usage: inputBreakdown(r.row.usage), cost: r.parts.total, cost_parts: r.parts }));
  return result;
}
export function aggregate(rows, settings, annotations = {}, now = Date.now()) {
  const models = group(rows, modelKey).map(([key, rs]) => ({ key, provider: rs[0].provider,
    actual_model: rs[0].actual_model, requested_model: rs[0].requested_model,
    client_apps: [...new Set(rs.map(r => r.client_app ?? "unknown"))].sort(),
    transports: [...new Set(rs.map(r => r.transport))], ...summarize(rs, settings) })).sort((a, b) => b.requests - a.requests);
  const routes = group(rows, r => JSON.stringify([r.client_app ?? "unknown", r.provider]))
    .map(([key, rs]) => ({ key, client_app: rs[0].client_app ?? "unknown", provider: rs[0].provider,
      legacy_provider_count: rs.filter(r => r.provider_source === "legacy_default").length,
      ...summarize(rs, settings) })).sort((a, b) => b.requests - a.requests);
  const sessions = group(rows.filter(r => r.session_key), r => r.session_key).map(([key, rs]) => ({
    key, title: rs[0].session_title ?? key, source: rs[0].session_source,
    archived: rs[0].session_archived ?? null, archived_at: rs[0].session_archived_at ?? null,
    annotation: { ...annotations[key], category: annotations[key]?.category ?? "",
      manual_outcome: annotations[key]?.outcome ?? "unrated",
      outcome: annotations[key]?.outcome && annotations[key].outcome !== "unrated" ? annotations[key].outcome : rs[0].session_archived ? "resolved" : "unrated",
      source: annotations[key]?.outcome && annotations[key].outcome !== "unrated" ? "manual" : rs[0].session_archived ? "archive" : "unrated" },
    first: Math.min(...rs.map(r => r.started)), last: Math.max(...rs.map(r => r.time)),
    models: [...new Set(rs.map(r => r.actual_model ?? `${r.requested_model ?? "?"} (unconfirmed)`))],
    routes: [...new Map(rs.map(r => [JSON.stringify([r.client_app, r.provider]), { client_app: r.client_app, provider: r.provider }])).values()],
    diagnostics: diagnoseSession(rs, settings),
    ...summarize(rs, settings)
  })).sort((a, b) => b.last - a.last);
  const earliest = rows.length ? Math.min(...rows.map(r => r.time)) : now;
  const bucket = now - earliest > 2 * 86400000 ? 86400000 : 3600000;
  const timeline = group(rows, r => Math.floor(r.time / bucket) * bucket)
    .map(([time, rs]) => ({ time, ...summarize(rs, settings) })).sort((a, b) => a.time - b.time);
  const resolved = sessions.filter(s => s.annotation.outcome === "resolved");
  return { summary: summarize(rows, settings), models, routes, sessions, timeline, bucket,
    efficiency: { resolved: resolved.length,
      requests_per_resolved: mean(resolved.map(s => s.requests)),
      cost_per_resolved: mean(resolved.filter(s => s.priced_count === s.requests).map(s => s.cost)),
      fully_priced_resolved: resolved.filter(s => s.priced_count === s.requests).length }
  };
}
