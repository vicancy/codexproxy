import { renderSessionReview, renderReviewTable, renderSessionDiagnosis } from "./review.js";
import { renderCompletionComparison } from "./comparison.js";
import { renderEffortComparison } from "./effort.js";
import { renderInsights, renderModelChart } from "./insights.js";
const $ = selector => document.querySelector(selector);
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v, digits = 0) => v === null || v === undefined ? "—" : new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }).format(v);
const compact = v => v === null || v === undefined ? "—" : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(v);
const pct = (n, d) => d ? `${num(n / d * 100, 1)}%` : "—";
const seconds = v => v === null || v === undefined ? "—" : `${num(v / 1000, 2)} s`;
const date = v => new Date(v).toLocaleString("en-GB", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const outcomes = { unrated: "Unrated", in_progress: "In progress", resolved: "Complete", failed: "Incomplete", completed: "Succeeded", http_error: "HTTP error", response_error: "Upstream error", transport_error: "Connection error", client_disconnected: "Client disconnected", cancelled: "Cancelled", incomplete: "Incomplete", stream_interrupted: "Stream interrupted", authentication_error: "Authentication failed", request_error: "Request error" };
let data, view = ["#insights", "#comparison", "#effort"].includes(location.hash) ? location.hash.slice(1) : "overview", loading = false, refreshQueued = false, page = 0, query = "", outcomeFilter = "", categoryFilter = "", requestSession = "", detailKey = null, toastTimer;
let comparisonCategory = null, comparisonRequest = 0;
let insightSession = "", insightMetric = "input";
const titles = { overview: ["Session cost review", "Find expensive sessions, inspect the evidence, decide what to change."], sessions: ["Sessions", "From individual model calls to completed tasks."], models: ["Models", "Compare cost, speed and reliability."], requests: ["Requests", "Trace each request and inspect the numbers behind it."], settings: ["Pricing", "Track usage trends with automatically updated public prices."], guide: ["Metric guide", "Definitions and coverage behind each metric."] };
titles.insights = ["Usage insights", "Find cost drivers, context growth and expensive requests."];
titles.comparison = ["Task completion comparison", "Compare model calls and tokens per completed session, by model and harness."];
titles.effort = ["Thinking levels", "Compare token usage, estimated cost and latency across reasoning effort levels."];
const money = v => v === null || v === undefined ? "Unpriced" : `${data?.settings.currency ?? "USD"} ${num(v, 4)}`;
const partial = (count, total) => `${num(count)} / ${num(total)} requests with data`;
const token = (s, key) => compact(s.tokens[key].value);
const modelName = m => m.actual_model ?? `${m.requested_model ?? "Unknown"} · Unconfirmed`;
const appName = value => ({ codex: "Codex", "github-copilot": "GitHub Copilot", unknown: "Unknown app" })[value] ?? "Unknown app";
const providerName = value => ({ azure: "Azure OpenAI", "github-copilot": "GitHub Copilot", unknown: "Unknown provider" })[value] ?? value;
const routeName = r => (r.client_apps ? r.client_apps.map(appName).join(" / ") : appName(r.client_app)) + " → " + providerName(r.provider);
const pill = o => `<span class="pill ${esc(o)}">${esc(outcomes[o] ?? o)}</span>`;

async function api(path, options) {
  const response = await fetch(path, { ...options, headers: { "content-type": "application/json", "x-dashboard-request": "1", ...options?.headers } });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  return result;
}
function params(extra = {}) {
  return new URLSearchParams({ range: $("#range").value, client_app: $("#client-app").value, provider: $("#provider").value, model: $("#model").value, ...extra });
}
function toast(message) { clearTimeout(toastTimer); $("#toast").textContent = message; $("#toast").hidden = false; toastTimer = setTimeout(() => $("#toast").hidden = true, 4000); }
function card(label, value, sub, featured = false) { return `<article class="card ${featured ? "featured" : ""}"><div class="label">${esc(label)}<span>↗</span></div><div class="metric">${esc(value)}</div><div class="sub">${esc(sub)}</div></article>`; }
function panel(title, sub, body, action = "") { return `<section class="panel"><div class="panel-head"><h2>${esc(title)}<small>${esc(sub)}</small></h2>${action}</div>${body}</section>`; }
function empty(message) { return `<div class="empty">${esc(message)}</div>`; }
function metricStrip(s) { return `<div class="stats-strip"><div class="mini-stat"><span class="muted">Duration · P50 / P95</span><b>${seconds(s.duration_p50)}</b><span class="muted">P95 ${seconds(s.duration_p95)} · ${partial(s.duration_count, s.requests)}</span></div><div class="mini-stat"><span class="muted">First text · P50</span><b>${seconds(s.first_text_p50)}</b><span class="muted">${partial(s.first_text_count, s.requests)}</span></div><div class="mini-stat"><span class="muted">Error rate</span><b>${pct(s.errors, s.requests)}</b><span class="muted">${num(s.errors)} errors · ${num(s.limited)} rate limited</span></div><div class="mini-stat"><span class="muted">End-to-end output rate · P50</span><b>${num(s.throughput_p50, 1)} <small>tok/s</small></b><span class="muted">Includes waiting and reasoning</span></div></div>`; }

function chart(points, { title = "Token usage over time", sub = "Reported input and output tokens; missing usage excluded" } = {}) {
  if (!points.length) return panel(title, sub, empty("No requests in this time range"));
  const max = Math.max(1, ...points.flatMap(p => [p.input ?? 0, p.output ?? 0]));
  const bars = points.map(p => `<div class="bar-group" title="${esc(`${date(p.time)} · Total input ${num(p.input)} · Uncached ${num(p.uncached)} · Cache read ${num(p.cached)} · Unknown cache details ${num(p.unclassified)} · output ${num(p.output)}`)}"><div class="input-stack"><div class="bar unknown-input" data-height="${(p.unclassified ?? 0) / max * 100}"></div><div class="bar cached" data-height="${(p.cached ?? 0) / max * 100}"></div><div class="bar" data-height="${(p.uncached ?? 0) / max * 100}"></div></div><div class="bar out" data-height="${(p.output ?? 0) / max * 100}"></div></div>`).join("");
  return panel(title, sub, `<div class="legend"><span><i></i>Uncached input</span><span><i class="cached"></i>Cache read</span><span><i class="output"></i>Output · includes reasoning</span>${points.some(p => p.unclassified > 0) ? '<span><i class="unknown-input"></i>Unknown cache details</span>' : ""}<span>Peak ${compact(max)} tokens</span></div><div class="chart" role="img" aria-label="${esc(title)}">${bars}</div><div class="axis"><span>${date(points[0].time)}</span><span>${date(points.at(-1).time)}</span></div>`, '<span class="tag">OBSERVED USAGE</span>');
}
function inputStats(s) {
  const b = s.input_breakdown;
  const values = [["Total input", token(s, "input_tokens"), partial(s.tokens.input_tokens.count, s.requests)],
    ["Uncached input", compact(b.uncached), `Total input − cache reads · ${b.count} samples`],
    ["Cache read", compact(b.cached), `Cache hit rate ${s.cache_ratio === null ? "—" : pct(s.cache_ratio, 1)} · same sample set`],
    ["Input with unknown cache details", compact(b.unclassified), "Total known; cache breakdown unavailable"]];
  return panel("Input token breakdown", "Total input includes cache reads; uncached input includes reported cache writes", `<div class="stats-strip">${values.map(([label, value, sub]) => `<div class="mini-stat"><span class="muted">${esc(label)}</span><b>${esc(value)}</b><span class="muted">${esc(sub)}</span></div>`).join("")}</div>`);
}
function costChart() {
  const title = "Estimated cost over time";
  const basis = data.settings.public_prices ? "Public Standard API prices / USD · manual overrides take priority" : `Manual rates / ${data.settings.currency}`;
  const sub = `${basis} · ${data.bucket === 86400000 ? "Daily" : "Hourly"} totals · history recalculated at current prices`;
  const action = '<button class="text-button" data-go="settings">Prices & sources ↗</button>';
  if (!data.timeline.some(p => p.priced_count)) return panel(title, sub, empty("No priced requests; missing models or usage remain unknown"), action);
  const buckets = new Map(data.timeline.map(p => [p.time, p])), points = [];
  for (let time = data.timeline[0].time; time <= data.timeline.at(-1).time; time += data.bucket) points.push(buckets.get(time) ?? { time, cost: 0, requests: 0, priced_count: 0 });
  const max = Math.max(0.000001, ...points.map(p => p.cost ?? 0));
  const bars = points.map(p => `<div class="bar-group" title="${esc(`${date(p.time)} · ${money(p.cost)} · ${p.priced_count}/${p.requests} priced`)}"><div class="bar cost ${p.cost === null ? "missing" : ""}" data-height="${p.cost === null ? 3 : p.cost / max * 100}"></div></div>`).join("");
  return panel(title, sub, `<div class="legend"><span><i></i>Known cost · ${money(data.summary.cost)}</span><span>Coverage: ${pct(data.summary.priced_count, data.summary.requests)} requests</span><span>Peak ${money(max)}</span><span>Dashed bars indicate unknown cost</span></div><div class="chart cost-chart" role="img" aria-label="Estimated cost over time">${bars}</div><div class="axis"><span>${date(points[0].time)}</span><span>${date(points.at(-1).time)}</span></div>`, action);
}
function routeTable() {
  const rows = data.routes.map(r => '<tr><td>' + esc(appName(r.client_app)) + '</td><td>' + esc(providerName(r.provider)) +
    (r.legacy_provider_count ? '<small>' + num(r.legacy_provider_count) + ' historical requests attributed to Azure</small>' : '') +
    '</td><td>' + num(r.requests) + '</td><td>' + token(r, "input_tokens") + ' / ' + token(r, "output_tokens") + '</td><td>' + esc(money(r.cost)) + '</td></tr>').join("");
  return panel("Request routes", "Client app → provider · independent filters", rows ? '<div class="table-wrap"><table><thead><tr><th>Client app</th><th>Provider</th><th>Calls</th><th>Total input / Output</th><th>Estimated cost</th></tr></thead><tbody>' + rows + '</tbody></table></div>' : empty("No request routes yet"));
}
function overview() { return renderSessionReview(data); }
function comparisonView() { return `<div id="comparison-content">${empty("Loading complete session records…")}</div>`; }
async function loadComparison() {
  const request = ++comparisonRequest, query = params();
  if (comparisonCategory !== null) query.set("category", comparisonCategory);
  try {
    const result = await api(`/api/comparison?${query}`);
    if (view !== "comparison" || request !== comparisonRequest) return;
    $("#comparison-content").innerHTML = renderCompletionComparison(result);
  } catch (error) { if (view === "comparison" && request === comparisonRequest) $("#comparison-content").innerHTML = empty(error.message); }
}
function sessionTable(rows) { return renderReviewTable(rows, data); }
function sessionView() {
  const e = data.efficiency;
  const rows = data.sessions.filter(s => (!query || `${s.title} ${s.models.join(" ")} ${s.key}`.toLowerCase().includes(query.toLowerCase())) && (!outcomeFilter || s.annotation.outcome === outcomeFilter) && (!categoryFilter || s.annotation.category === categoryFilter));
  const categories = [...new Set(data.sessions.map(s => s.annotation.category).filter(Boolean))];
  return `<div class="kpis">${card("Linked sessions", num(data.sessions.length), `${data.summary.session_count} requests linked`, true)}${card("Completed sessions", num(e.resolved), `${data.sessions.filter(s => s.annotation.source === "archive").length} completed by archive · others marked manually`)}${card("Calls / completed session", num(e.requests_per_resolved, 1), "Calls within the current filters only")}${card("Cost / completed session", money(e.cost_per_resolved), `${e.fully_priced_resolved} completed sessions with full cost coverage`)}</div>
    ${panel("Session list", "Treat a session as a task; compare similar task types and difficulty", `<div class="search-row"><input id="session-search" type="search" placeholder="Search sessions, models or IDs" aria-label="Search sessions" value="${esc(query)}"><select id="outcome-filter" aria-label="Outcome filter"><option value="">All outcomes</option>${["unrated", "in_progress", "resolved", "failed"].map(o => `<option value="${o}" ${outcomeFilter === o ? "selected" : ""}>${outcomes[o]}</option>`).join("")}</select><select id="category-filter" aria-label="Task type filter"><option value="">All task types</option>${categories.map(c => `<option ${categoryFilter === c ? "selected" : ""}>${esc(c)}</option>`).join("")}</select><span class="session-search-result">${rows.length} sessions</span></div><div id="session-table">${sessionTable(rows)}</div><p class="hint">${num(data.source.sessions.archived)} archived sessions found locally; ${data.sessions.filter(s => s.archived).length} have linked proxy requests in this time range. The remaining archived sessions are excluded from usage and average cost. Session details count turns and tool calls from local Codex records. A session may cover multiple tasks. Archiving marks it complete unless a manual outcome overrides it; unarchiving removes automatic completion.</p>`)}
  `;
}
function modelsView() {
  const body = !data.models.length ? empty("No model data yet") : `<div class="table-wrap"><table><thead><tr><th>Client app → provider / reported model</th><th>Calls</th><th>Total input</th><th>Uncached input</th><th>Cache read</th><th>Output</th><th>Duration P50 / P95</th><th>First text P50</th><th>Error rate</th><th>Estimated cost</th></tr></thead><tbody>${data.models.map(m => `<tr><td>${esc(modelName(m))}<small>${esc(routeName(m))} · ${esc(m.transports.join(" / "))}</small></td><td>${m.requests}</td><td>${token(m, "input_tokens")}<small>${partial(m.tokens.input_tokens.count, m.requests)}</small></td><td>${token(m, "uncached_input_tokens")}<small>${partial(m.tokens.uncached_input_tokens.count, m.requests)}</small></td><td>${token(m, "cached_input_tokens")}</td><td>${token(m, "output_tokens")}<small>${partial(m.tokens.output_tokens.count, m.requests)}</small></td><td>${seconds(m.duration_p50)}<small>P95 ${seconds(m.duration_p95)}</small></td><td>${seconds(m.first_text_p50)}<small>${m.first_text_count} samples</small></td><td>${pct(m.errors, m.requests)}</td><td>${esc(money(m.cost))}<small>${m.priced_count}/${m.requests} priced</small></td></tr>`).join("")}</tbody></table></div>`;
  return renderModelChart(data) + panel("Model performance", "Grouped by provider + reported model; unconfirmed models are separate", body + '<p class="hint">Task type, reasoning effort and context length affect speed and cost. Fewer calls or tokens alone do not establish better model quality.</p>') + panel("Reliability breakdown", "Client IDs can span multiple model calls; reuse does not identify retries", `<div class="stats-strip">${[["Rate-limited requests", data.summary.limited], ["Cancelled / disconnected", data.summary.aborted], ["Incomplete responses", data.summary.incomplete], ["Requests reusing a client ID", data.summary.reused_client_request_ids]].map(([l, v]) => `<div class="mini-stat"><span class="muted">${l}</span><b>${num(v)}</b></div>`).join("")}</div><p class="hint">${data.summary.correlated_requests}/${data.summary.requests} requests include a client request ID. Retry counts are not available from these identifiers.</p>`);
}
function requestTable(rows) {
  if (!rows.length) return empty("No matching requests");
  return `<div class="table-wrap"><table><thead><tr><th>Time / request ID</th><th>Client app → provider / remote model</th><th>Input / cache breakdown</th><th>Output / Reasoning</th><th>Duration / first text</th><th>Outcome</th><th>Estimated cost</th></tr></thead><tbody>${rows.map(r => `<tr><td><button class="name-button" data-request="${esc(r.id)}">${date(r.time)}</button><small>${esc(r.id.slice(0, 8))}</small></td><td>${esc(modelName(r))}<small>${esc(routeName(r))} · ${esc(r.transport)} · ${esc(r.effort ?? "Unknown effort")}</small></td><td>${num(r.usage.input_tokens)}<small>Uncached ${num(r.usage.uncached_input_tokens)} · Cached ${num(r.usage.cached_input_tokens)}</small></td><td>${num(r.usage.output_tokens)}<small>Reasoning ${num(r.usage.reasoning_output_tokens)}</small></td><td>${seconds(r.duration_ms)}<small>First text ${seconds(r.first_text_ms)}</small></td><td>${pill(r.outcome)}<small>${r.status ?? "—"}${r.error_code ? ` · ${esc(r.error_code)}` : ""}</small></td><td>${esc(money(r.cost))}</td></tr>`).join("")}</tbody></table></div>`;
}
let visibleRequests = [];
async function loadRequests() {
  const snapshot = params({ page, session: requestSession }).toString();
  const r = await api(`/api/requests?${snapshot}`);
  if (view !== "requests" || snapshot !== params({ page, session: requestSession }).toString()) return;
  visibleRequests = r.rows;
  $("#request-list").innerHTML = requestTable(r.rows) + `<div class="pager"><span class="muted">${num(r.total)} requests · Page ${r.page + 1} / ${Math.max(1, Math.ceil(r.total / 50))}</span><button class="button" data-page="-1" ${page === 0 ? "disabled" : ""}>Previous</button><button class="button" data-page="1" ${(page + 1) * 50 >= r.total ? "disabled" : ""}>Next</button></div>`;
}
function requestsView() { return panel(requestSession === "unattributed" ? "Unattributed requests" : "Request details", "One record per proxy request; duplicate log entries removed by request ID", `<div class="search-row"><button class="button" id="export">Export page as JSON</button>${requestSession ? '<button class="text-button" id="clear-session">Show all requests</button>' : ""}</div><div id="request-list">${empty("Loading requests…")}</div>`); }
function rateRow(r = {}) { return `<tr><td><input class="provider-input" aria-label="Pricing provider" placeholder="github-copilot" value="${esc(r.provider)}" required></td><td><input class="model-input" aria-label="Pricing model" placeholder="Reported model name" value="${esc(r.model)}" required></td>${["input", "cached", "cache_write", "output"].map(k => `<td><input type="number" aria-label="${k.replace("_", " ")} rate" data-rate="${k}" min="0" max="1000000" step="any" value="${r[k] ?? ""}"${k === "cache_write" ? ' placeholder="Optional"' : " required"}></td>`).join("")}<td><button type="button" class="text-button" data-remove-rate>Remove</button></td></tr>`; }
function publicPricesView() {
  const p = data.settings.public_pricing;
  const githubPricing = "https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing";
  const sourceLink = r => /^https:\/\/developers\.openai\.com\/api\/docs\/models\/[a-z0-9.-]+$/.test(r.source)
    ? `<a href="${esc(r.source)}" target="_blank" rel="noreferrer">OpenAI ↗</a>`
    : r.source === githubPricing ? `<a href="${githubPricing}" target="_blank" rel="noreferrer">GitHub Copilot ↗</a>` : "Public source";
  const rows = p.rates.map(r => `<tr><td>${esc(r.model)}</td><td>$${num(r.input, 4)}</td><td>$${num(r.cached, 4)}</td><td>$${num(r.cache_write, 4)}</td><td>$${num(r.output, 4)}</td><td>${r.long_context ? `${num(r.long_context.threshold)}<small>Input / cache ×${r.long_context.input_multiplier} · Output ×${r.long_context.output_multiplier}</small>` : "None<small>One rate across the context window</small>"}</td><td>${sourceLink(r)}<small>${esc(new Date(r.updated_at).toLocaleString("en-GB"))} · ${esc({ bundled: "Bundled snapshot", cached: "Local cache", live: "Live update" }[r.origin])}</small></td></tr>`).join("");
  return panel("Public reference prices", "USD per million tokens · Standard pricing · refreshed every 24 hours", `<div class="table-wrap"><table><thead><tr><th>Reported model</th><th>Input</th><th>Cached input</th><th>Cache write</th><th>Output</th><th>Long context above</th><th>Source / price updated</th></tr></thead><tbody>${rows}</tbody></table></div><p class="settings-note">${p.error ? esc(p.error) : `Last checked: ${p.checked_at ? esc(new Date(p.checked_at).toLocaleString("en-GB")) : "Waiting for first online check"}`}. Previous prices are retained if an update fails.</p><p class="settings-note">The same public Standard API prices are applied across providers to compare usage trends. Published long-context tiers apply; Fast, Batch and other service-tier adjustments are not inferred. Models without published rates remain unpriced.</p>`, '<button class="button" id="refresh-prices">Refresh public prices</button>');
}
function settingsView() {
  return `<div id="public-prices">${publicPricesView()}</div>`
    + panel("Pricing & manual overrides", "Public prices work out of the box; manual rates take priority", `<form id="rates-form"><div class="search-row"><label class="check-label"><input type="checkbox" id="public-prices-enabled" ${data.settings.public_prices ? "checked" : ""}>Use public prices (USD)</label><label>Currency<select id="currency">${["USD", "AUD", "CNY", "EUR"].map(c => `<option ${c === data.settings.currency ? "selected" : ""}>${c}</option>`).join("")}</select></label></div><div class="table-wrap"><table class="settings-table"><thead><tr><th>Provider</th><th>Reported model</th><th>Input</th><th>Cached input</th><th>Cache write</th><th>Output</th><th></th></tr></thead><tbody id="rates">${data.settings.rates.map(rateRow).join("")}</tbody></table></div><div class="settings-actions"><div><button type="button" class="button" id="add-rate">＋ Add model</button> <button type="button" class="button" id="add-observed">Add observed models</button></div><button type="submit" class="button primary">Save rates</button></div></form><p class="settings-note">History is recalculated at current prices, without currency conversion. Ordinary input, cache reads and cache writes are priced separately; output includes reasoning tokens. Public rates apply published long-context tiers. Manual rates are fixed, without long-context tiers; leave cache write blank to keep calls with cache writes unpriced.</p><p class="settings-note">Cost remains unknown when the reported model, required usage or cache-write price is missing. Only an explicit zero rate means free. Remove an override to restore public pricing.</p>`)
    + panel("Compare trends", "Estimated cost is not your bill", `<p class="settings-note">Copilot plans, subscription allowances, negotiated discounts, taxes and Azure provisioned throughput are excluded. Price updates recalculate history consistently for model and session comparisons. <a href="https://docs.github.com/en/copilot/reference/copilot-billing" target="_blank" rel="noreferrer">GitHub Copilot billing ↗</a></p>`);
}
function guideView() {
  return `<section class="panel guide"><h2>01 / Session cost review</h2><p>The default page ranks sessions by known estimated cost in the current filters. Unpriced calls are excluded, not treated as free. Input and output cost shares describe priced requests only. High cost, cache hits and short output do not measure useful work or prove waste.</p><p>Open a session for the five most expensive matching calls, local user turns, tool activity, large text outputs and compaction timestamps. Local evidence merges matching rollout files and deduplicates call and turn IDs. Exact repeats of recognized browser reference blocks are counted within the selected range. Only counters, dates and tool categories are returned; raw tool content is not stored. Character counts are not token or dollar estimates.</p><h2>02 / Usage and models</h2><p>Input, output, cached input and reasoning output come from upstream usage counters. Cached input is a subset of input; reasoning output is a subset of output. Uncached input = total input − cache reads, including separately reported cache writes. Missing cache details are not inferred. Charts stack uncached input, cache reads and input with unknown cache details. Totals show known values with request coverage; “—” means unknown. Tokens reused in later context count again as input.</p><p>The reported model is the model declared in the upstream response. The requested model may be an alias. Internal deployments and routing are not observable. Without a reported model, the request is marked unconfirmed and remains unpriced.</p><h2>02 / Speed and reliability</h2><ul><li>P50 is the median; P95 is the duration at or below which 95% of samples fall, using nearest rank. Small samples are less stable.</li><li>First-text latency runs from request start to the first nonempty output text delta, including network, queueing and reasoning. It measures visible text arrival, not exact internal model TTFT. Missing historical or non-streaming values are not inferred.</li><li>First-byte latency may refer only to SSE metadata and cannot replace first-text latency.</li><li>End-to-end output rate = output tokens / total request seconds. It includes waiting and reasoning, not just decoding.</li><li>Error rate includes *_error and stream_interrupted. Cancellations, client disconnects and incomplete responses are counted separately. Upstream errors inside HTTP 200 responses also count as errors.</li><li>A client request ID can span multiple model calls. Reuse does not establish a retry; retry counts remain unknown.</li></ul><h2>03 / Calls per completed task</h2><p>Model calls, user turns and tool calls are different metrics. Session details count agent turns from task_started events in local Codex rollouts. Turns triggered by composer or edit_user_message count as confirmed user turns; other and unknown triggers are shown separately. Function and custom tool calls are deduplicated by call ID. Turn and tool counts cover the whole session within the selected time range, independent of app, provider and model filters.</p><p>A session is treated as a task. Archiving automatically marks it complete. Manual Complete, Incomplete or In progress outcomes override that state; Automatic restores the archive rule. Unarchiving removes automatic completion without changing manual outcomes. Archive state comes from the local Codex database and archived_sessions directory and refreshes about once a minute. You can label the task type manually. Calls and cost per completed session use the current filters and may represent only part of a long session. For full-session comparisons, choose All collected data and check log coverage and task type. An assistant response ending does not imply a solved task.</p><h2>04 / Client apps and providers</h2><p>The client app sends requests to the proxy, such as Codex or GitHub Copilot. The provider is the service the proxy forwards to, such as Azure OpenAI or GitHub Copilot. These dimensions are recorded and filtered independently. Routes appear as client app → provider. Models and rates are grouped by provider.</p><p>Client attribution uses an explicit app header first, then incoming client identifiers. An exact match to a local Codex session can also identify the app. Otherwise, it remains Unknown app. Historical records without provider attribution use Azure, the only provider supported at the time, and show Historical Azure default in request details.</p><h2>05 / Data scope</h2><p>The dashboard initially imports up to 30 days of available systemd logs and continuously saves selected completion metadata to local SQLite. It resumes from the journal cursor after a restart and deduplicates request IDs. In-progress requests are excluded. Missing historical token, session or latency fields remain unknown.</p><p>Time filters use a rolling window at refresh time. Charts, request totals, costs and session activity use only records inside that window. The stored-record count and local archived-session count cover all time. Completion uses the current session status, not the date it was archived. A session active in this window may have started earlier.</p><p>Session headers take priority. Otherwise, SHA-256(prompt_cache_key) is matched exactly against hashes of local session IDs. Requests with only a cache key are grouped by that key; requests without an attribution signal remain separate. Titles come from local session_index.jsonl. Prompts, response text, tool arguments and credentials are not stored in the dashboard database.</p><p>Reference: <a href="https://opentelemetry.io/blog/2026/genai-observability/" target="_blank" rel="noreferrer">OpenTelemetry GenAI observability ↗</a>. Task completion rate and cost per task depend on session outcomes, not just API success.</p></section>`;
}
function applyBars() { document.querySelectorAll("[data-height]").forEach(el => el.style.height = `${Number(el.dataset.height)}%`); document.querySelectorAll("[data-width]").forEach(el => el.style.width = `${Number(el.dataset.width)}%`); }
function render() {
  if (!data) return;
  document.body.dataset.view = view;
  $("#title").textContent = titles[view][0]; $("#subtitle").textContent = titles[view][1];
  document.querySelectorAll("nav button").forEach(b => b.classList.toggle("active", b.dataset.view === view));
  $(".filters").hidden = ["settings", "guide"].includes(view);
  $("#content").innerHTML = ({ overview, comparison: comparisonView, effort: () => renderEffortComparison(data), insights: () => renderInsights(data, { session: insightSession, metric: insightMetric }), sessions: sessionView, models: modelsView, requests: requestsView, settings: settingsView, guide: guideView })[view]();
  applyBars();
  if (view === "requests") loadRequests().catch(e => toast(e.message));
  if (view === "comparison") loadComparison();
}
function setOptions(selector, values, label) {
  const el = $(selector), selected = el.value;
  el.innerHTML = `<option value="">${label}</option>` + values.map(v => `<option value="${esc(v.value)}">${esc(v.label)}</option>`).join("");
  el.value = values.some(v => v.value === selected) ? selected : "";
}
async function refresh(manual = false) {
  if (loading) { refreshQueued ||= manual; return; }
  loading = true;
  const requested = params().toString();
  try {
    const result = await api(`/api/data?${requested}`);
    if (requested !== params().toString()) { refreshQueued = true; return; }
    data = result;
    setOptions("#client-app", data.options.client_apps.map(p => ({ value: p, label: appName(p) })), "All apps");
    setOptions("#provider", data.options.providers.map(p => ({ value: p, label: providerName(p) })), "All providers");
    setOptions("#model", data.options.models.map(m => ({ value: m.key, label: `${modelName(m)} · ${providerName(m.provider)}` })), "All models");
    if (requested !== params().toString()) { refreshQueued = true; return; }
    const errors = [data.source.error, data.source.sessions.error, data.limited ? "Over 100,000 requests in this range. Showing the latest records; select a shorter range." : null].filter(Boolean);
    $("#notice").textContent = errors.join(" · "); $("#notice").hidden = !errors.length;
    $("#connection").textContent = data.source.state === "following" ? "● Logs connected" : "Log connection issue";
    $("#connection").classList.toggle("error", data.source.state !== "following");
    $("#updated").textContent = `${new Date(data.generated_at).toLocaleTimeString("en-GB")} updated · ${num(data.source.stored_requests)} stored across all time`;
    // Keep unsaved inputs, text selection and open dialogs stable during background refresh.
    if (manual || !["settings", "guide", "sessions", "insights", "comparison", "effort"].includes(view) && !$("#detail").open) render();
    else if (["sessions", "insights", "comparison", "effort"].includes(view) && !$("#detail").open && !$("#content").contains(document.activeElement)) render();
    if (!$("#content").dataset.loaded) { render(); $("#content").dataset.loaded = "1"; }
  } catch (error) { $("#notice").textContent = error.message; $("#notice").hidden = false; $("#connection").textContent = "Connection failed"; $("#connection").classList.add("error"); }
  finally { loading = false; if (refreshQueued) { refreshQueued = false; refresh(true); } }
}
function go(next) { view = next; page = 0; history.replaceState(null, "", ["insights", "comparison", "effort"].includes(next) ? `#${next}` : location.pathname); render(); }

async function openSession(key, allCalls = false) {
  const sessionParams = allCalls ? new URLSearchParams({ range: "all", session: key }) : params({ session: key });
  const sessionData = allCalls ? await api(`/api/data?${sessionParams}`) : data;
  const s = sessionData.sessions.find(s => s.key === key);
  if (!s) return;
  detailKey = key;
  $("#detail-content").innerHTML = `<h2>${esc(s.title)}</h2><p class="muted">${esc(key)} · ${s.source === "session_header" ? "Session header" : s.source === "cache_key_matches_session_id" ? "Cache key matches local session ID" : "Grouped by cache key"}</p><details class="outcome-edit"><summary>Session outcome and task type</summary><p class="hint">${s.archived ? "Archived; automatically marked complete" : "No confirmed archive; not automatically marked complete"}${s.archived_at ? ` · Archived ${date(s.archived_at)}` : ""}. Manual outcomes take priority; choose Automatic to use archive status.</p><div class="annotation"><label>Outcome<select id="annotation-outcome">${["unrated", "in_progress", "resolved", "failed"].map(o => `<option value="${o}" ${(s.annotation.manual_outcome ?? "unrated") === o ? "selected" : ""}>${o === "unrated" ? "Automatic (archive status)" : outcomes[o]}</option>`).join("")}</select></label><label>Task type<input id="annotation-category" maxlength="80" placeholder="e.g. Bug fix / Feature / Research" value="${esc(s.annotation.category)}"></label><button class="button primary" id="save-annotation">Save outcome</button></div></details><div id="rounds">${empty("Loading local session turns…")}</div><div id="session-requests"></div>`;
  if (!$("#detail").open) $("#detail").showModal();
  try {
    const [rounds, requests] = await Promise.all([api(`/api/session?${sessionParams}`), api(`/api/requests?${sessionParams}`)]);
    if (detailKey !== key || !$("#detail").open) return;
    visibleRequests = [...requests.rows, ...rounds.diagnostics.expensive_requests];
    $("#rounds").innerHTML = (allCalls ? '<p class="hint">Full collected session · all apps, upstreams and models · matches the completion comparison.</p>' : "") + renderSessionDiagnosis(s, rounds, sessionData);
    const points = requests.rows.toReversed().map(r => ({ time: r.time, input: r.usage.input_tokens, uncached: r.usage.uncached_input_tokens, cached: r.usage.uncached_input_tokens === null ? null : r.usage.cached_input_tokens, unclassified: r.usage.uncached_input_tokens === null ? r.usage.input_tokens : 0, output: r.usage.output_tokens }));
    $("#session-requests").innerHTML = '<details class="request-history"><summary>Latest requests and context chart</summary>' + chart(points, { title: "Context and output over time", sub: `Latest ${requests.rows.length} matching calls in time order; hover for usage` }) + panel("Session requests", `${requests.total} matching requests; showing the latest ${requests.rows.length}`, requestTable(requests.rows)) + "</details>";
    applyBars();
  } catch (error) { if (detailKey === key && $("#rounds")) $("#rounds").innerHTML = empty(error.message); }
}
function openRequest(id) {
  const r = visibleRequests.find(r => r.id === id) ?? data.insights.outliers.find(r => r.id === id);
  if (!r) return;
  detailKey = null;
  $("#detail-content").innerHTML = `${r.session_key ? `<button class="text-button" data-session="${esc(r.session_key)}">← Back to session</button>` : ""}<h2>Request details</h2><p class="muted">${esc(r.id)}</p><div class="table-wrap"><table><tbody>${Object.entries({ "Time": new Date(r.time).toLocaleString("en-GB"), "Requested model": r.requested_model ?? "Unknown", "Reported model": r.actual_model ?? "Unknown", "Client app": appName(r.client_app), "Client attribution": ({ explicit_header: "Explicit app header", originator: "Client originator", user_agent: "Client User-Agent", editor_plugin: "Client plugin identifier", session_metadata: "Exact local Codex session match" })[r.client_app_source] ?? "Not recorded or unrecognized", "Provider": providerName(r.provider), "Provider attribution": r.provider_source === "legacy_default" ? "Historical Azure default" : "Request log", "Transport": r.transport, "Session": r.session_title ?? "Unattributed", "Client request ID": r.client_request_id ?? "Unknown", "Requested thinking level": r.requested_effort ?? "Not recorded", "Forwarded thinking level": r.effort ?? "Unknown", "Outcome": outcomes[r.outcome] ?? r.outcome, "HTTP status": r.status ?? "Unknown", "Duration": seconds(r.duration_ms), "First byte": seconds(r.first_byte_ms), "First text": seconds(r.first_text_ms), "Reported tool calls": num(r.tool_calls), ...Object.fromEntries(Object.entries(r.usage).map(([k, v]) => [k, num(v)])), "Estimated cost": money(r.cost) }).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join("")}</tbody></table></div><p class="hint">Metadata only. Prompts, response text and tool arguments are not stored.</p>`;
  if (!$("#detail").open) $("#detail").showModal();
}

document.addEventListener("click", async event => {
  const b = event.target.closest("button"); if (!b) return;
  try {
    if (b.dataset.view || b.dataset.go) go(b.dataset.view ?? b.dataset.go);
    if (b.dataset.insightModel) { $("#model").value = b.dataset.insightModel; page = 0; await refresh(true); }
    if (b.id === "refresh") await refresh(view !== "settings");
    if (b.id === "refresh-prices") {
      b.disabled = true; b.textContent = "Updating…";
      const prices = await api("/api/prices/refresh", { method: "POST", body: "{}" });
      data.settings.public_pricing = prices;
      if ($("#public-prices")) $("#public-prices").innerHTML = publicPricesView();
      toast(prices.error ?? "Public prices checked; results are reused for one minute");
    }
    if (b.dataset.session) await openSession(b.dataset.session, view === "comparison");
    if (b.dataset.comparisonSession) await openSession(b.dataset.comparisonSession, true);
    if (b.dataset.request) openRequest(b.dataset.request);
    if (b.id === "close-detail") { detailKey = null; $("#detail").close(); render(); }
    if (b.hasAttribute("data-unattributed")) { requestSession = "unattributed"; go("requests"); }
    if (b.id === "clear-session") { requestSession = ""; page = 0; render(); }
    if (b.dataset.page) { page += Number(b.dataset.page); await loadRequests(); }
    if (b.id === "add-rate") $("#rates").insertAdjacentHTML("beforeend", rateRow());
    if (b.hasAttribute("data-remove-rate")) b.closest("tr").remove();
    if (b.id === "add-observed") {
      const existing = new Set([...$("#rates").rows].map(tr => JSON.stringify([tr.querySelector(".provider-input").value, tr.querySelector(".model-input").value])));
      for (const m of data.options.models.filter(m => m.actual_model && m.provider !== "unknown")) if (!existing.has(JSON.stringify([m.provider, m.actual_model]))) $("#rates").insertAdjacentHTML("beforeend", rateRow({ provider: m.provider, model: m.actual_model }));
    }
    if (b.id === "save-annotation") {
      b.disabled = true;
      await api("/api/annotation", { method: "PUT", body: JSON.stringify({ key: detailKey, outcome: $("#annotation-outcome").value, category: $("#annotation-category").value }) });
      toast("Session outcome saved"); await refresh(); b.disabled = false;
    }
    if (b.id === "export") {
      const href = URL.createObjectURL(new Blob([JSON.stringify(visibleRequests, null, 2)], { type: "application/json" }));
      const a = document.createElement("a"); a.href = href; a.download = "codexproxy-requests.json"; a.click(); setTimeout(() => URL.revokeObjectURL(href), 1000);
    }
  } catch (error) { b.disabled = false; toast(error.message); }
});
document.addEventListener("change", async event => {
  if (event.target.id === "comparison-category") { comparisonCategory = event.target.value === "*" ? null : JSON.parse(event.target.value); await loadComparison(); }
  if (event.target.id === "insight-session") { insightSession = event.target.value; render(); }
  if (event.target.id === "insight-metric") { insightMetric = event.target.value; render(); }
  if (["range", "client-app", "provider", "model"].includes(event.target.id)) { page = 0; await refresh(true); }
  if (event.target.id === "outcome-filter") { outcomeFilter = event.target.value; render(); }
  if (event.target.id === "category-filter") { categoryFilter = event.target.value; render(); }
});
document.addEventListener("input", event => {
  if (event.target.id !== "session-search") return;
  query = event.target.value;
  const rows = data.sessions.filter(s => (!query || `${s.title} ${s.models.join(" ")} ${s.key}`.toLowerCase().includes(query.toLowerCase())) && (!outcomeFilter || s.annotation.outcome === outcomeFilter) && (!categoryFilter || s.annotation.category === categoryFilter));
  $("#session-table").innerHTML = sessionTable(rows); $(".session-search-result").textContent = `${rows.length} sessions`;
});
document.addEventListener("submit", async event => {
  if (event.target.id !== "rates-form") return;
  event.preventDefault();
  const rates = [...$("#rates").rows].map(tr => ({ provider: tr.querySelector(".provider-input").value.trim(), model: tr.querySelector(".model-input").value.trim(), ...Object.fromEntries([...tr.querySelectorAll("[data-rate]")].map(i => [i.dataset.rate, i.value === "" ? null : Number(i.value)])) }));
  try { data.settings = await api("/api/settings", { method: "PUT", body: JSON.stringify({ currency: $("#currency").value, public_prices: $("#public-prices-enabled").checked, rates }) }); toast("Rates saved. Historical costs recalculated at the new rates."); await refresh(); } catch (error) { toast(error.message); }
});
$("#detail").addEventListener("cancel", () => { detailKey = null; });
await refresh(true);
setInterval(() => { if (!document.hidden) refresh(); }, 10000);
