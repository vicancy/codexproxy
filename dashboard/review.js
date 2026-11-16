const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v, digits = 0) => v == null ? "—" : new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }).format(v);
const pct = (n, d) => d > 0 && n != null ? `${num(n / d * 100, 1)}%` : "—";
const money = (v, data) => v == null ? "Unpriced" : `${esc(data.settings.currency)} ${num(v, v > 0 && v < 1 ? 4 : 2)}`;
const date = v => new Date(v).toLocaleString("en-GB", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const app = v => ({ codex: "Codex", "github-copilot": "GitHub Copilot" })[v] ?? "Unknown app";
const provider = v => ({ azure: "Azure", "github-copilot": "GitHub Copilot" })[v] ?? v;
const panel = (title, sub, body) => `<section class="panel review-panel"><div class="panel-head"><h2>${esc(title)}<small>${esc(sub)}</small></h2></div>${body}</section>`;
const inputCost = p => p.total == null ? null : p.input_uncached + p.input_cached + p.input_write + p.input_unknown;
function driver(s, data) {
  const d = s.diagnostics, p = d.parts, input = inputCost(p), f = d.unsuccessful;
  const major = p.total == null ? "No cost breakdown: usage or model pricing is missing."
    : p.total === 0 ? "Known usage is priced at zero under the selected rates."
    : input >= p.output ? `Input is ${pct(input, p.total)} of cost: ${money(input, data)}. Cache reads account for ${money(p.input_cached, data)}.`
    : `Output is ${pct(p.output, p.total)} of cost: ${money(p.output, data)} (includes reasoning).`;
  const failure = f.count ? `${num(f.count)} non-successful calls · ${f.cost == null ? "cost unavailable" : `${money(f.cost, data)} known cost`} (${f.priced_count}/${f.count} priced).` : "No non-successful calls recorded in this range.";
  return `<p>${major}</p><small>${failure}</small>`;
}
export function renderReviewTable(rows, data) {
  const sorted = rows.toSorted((a, b) => (b.cost ?? -1) - (a.cost ?? -1) || b.last - a.last);
  if (!sorted.length) return '<div class="empty">No linked sessions in the selected filters.</div>';
  return `<div class="table-wrap"><table class="review-table"><thead><tr><th>Session / route</th><th>Known cost</th><th>Calls / context</th><th>What drives the cost</th></tr></thead><tbody>${sorted.map(s => {
    const d = s.diagnostics;
    return `<tr><td><button class="name-button" data-session="${esc(s.key)}">${esc(s.title)}</button><small>${esc((s.routes ?? []).map(r => `${app(r.client_app)} → ${provider(r.provider)}`).join(" · "))}</small><small>${esc(s.models.join(" / "))} · ${date(s.last)}</small></td>
      <td><strong>${money(s.cost, data)}</strong><small>${pct(s.cost, data.summary.cost)} of known total</small><small>${s.priced_count}/${s.requests} calls priced</small></td>
      <td><strong>${num(s.requests)} calls</strong><small>${num(d.average_input)} input tokens / call</small><small>${d.input_samples}/${s.requests} input samples</small></td><td>${driver(s, data)}<button class="text-button" data-session="${esc(s.key)}">Inspect evidence →</button></td></tr>`;
  }).join("")}</tbody></table></div>`;
}
export function renderSessionReview(data) {
  const s = data.summary, sorted = data.sessions.toSorted((a, b) => (b.cost ?? -1) - (a.cost ?? -1));
  const unlinked = s.requests - s.session_count;
  return `<div class="review-summary"><div><span>Known estimated cost</span><strong>${money(s.cost, data)}</strong><small>${s.priced_count}/${s.requests} calls priced</small></div><div><span>Sessions with proxy calls</span><strong>${num(data.sessions.length)}</strong><small>${num(s.requests)} model calls in the selected range</small></div><div><span>Calls with unknown cost</span><strong>${num(s.requests - s.priced_count)}</strong><small>Excluded from cost totals and ranking</small></div></div>
    <p class="review-basis">${data.settings.public_prices ? "Public API reference prices, with any manual overrides; not a Copilot subscription bill." : "Estimates use your configured rates."} <button class="text-button" data-go="settings">Pricing & sources</button></p>
    ${panel("Sessions to investigate", "Highest known cost first. High cost is a reason to inspect, not proof of waste.", renderReviewTable(sorted.slice(0, 15), data) + `<div class="review-foot"><span>Showing ${Math.min(sorted.length, 15)} of ${sorted.length} sessions · current filters may cover only part of a session.</span><button class="text-button" data-go="sessions">All sessions →</button></div>`)}
    <p class="hint">${num(unlinked)} calls have no session attribution. <button class="text-button" data-unattributed>Inspect unattributed calls</button> · <button class="text-button" data-go="insights">Open charts</button></p>`;
}
export function renderSessionDiagnosis(s, detail, data) {
  const d = detail.diagnostics, p = d.parts, e = detail.evidence;
  const parts = [["Uncached input", p.input_uncached], ["Cache reads", p.input_cached], ["Cache writes", p.input_write], ["Input with unknown cache details", p.input_unknown], ["Output (includes reasoning)", p.output]];
  const cost = panel("Why this session costs this much", "Proxy records · selected time, app, provider and model filters", `<div class="review-lead"><strong>${money(p.total, data)}</strong><span>${num(s.requests)} calls · ${d.priced_count}/${s.requests} priced · ${money(d.average_cost, data)} / priced call</span></div>
    <p>${num(d.average_input)} average input tokens per call (${d.input_samples}/${s.requests} measured); peak ${num(d.max_input)}. Earlier conversation and tool results can be sent again on later calls.</p>
    <div class="table-wrap"><table class="cost-parts"><thead><tr><th>Cost component</th><th>Known cost</th><th>Share</th></tr></thead><tbody>${parts.map(([label, value]) => `<tr><td>${label}</td><td>${money(value, data)}</td><td>${pct(value, p.total)}</td></tr>`).join("")}</tbody></table></div>
    <div class="hint">${driver({ ...s, diagnostics: d }, data)}</div><p class="hint">Cache reads still have a price. These counters do not measure whether a token helped finish the task.</p>`);
  const turns = `<tr><th>Model calls vs user turns</th><td>${num(s.requests)} model calls · ${detail.available ? `${num(detail.user_turns)} confirmed user turns · ${num(detail.agent_turns)} total agent turns` : "User turns unavailable"}</td><td>One user turn can involve many model calls and tools.${detail.available ? ` Other triggers: ${detail.other_turns}; unknown: ${detail.unknown_trigger_turns}.` : ` ${esc(detail.reason)}`}</td></tr>`;
  const local = !e ? panel("Local session evidence", "Local Codex records are optional", `<p>${esc(detail.reason)}</p>`) : panel("Local session evidence", `Whole session in the selected time range · ${e.files} matching log files · not filtered by app, provider or model`,
    `${detail.model_filtered ? '<p class="notice">Model calls and cost are filtered; local turns and tool evidence include all apps, providers and models. Do not compare them as a per-turn rate.</p>' : ""}${e.ignored_files ? `<p class="hint">${e.ignored_files} files had a different session identity and were excluded.</p>` : ""}
    <div class="table-wrap"><table class="evidence-table"><thead><tr><th>Evidence</th><th>Observed</th><th>What to check</th></tr></thead><tbody>${turns}
      <tr><th>Tool activity</th><td>${num(detail.tool_calls)} tool calls · ${e.outputs_available ? `${num(e.output_count)} recorded outputs` : "Output records unavailable"}</td><td>Check whether calls advance the task, repeat a check, or recover from an error. Tool calls and model calls are not one-to-one.</td></tr>
      <tr><th>Large tool output</th><td>${e.outputs_available ? `${num(e.text_chars)} text characters · ${num(e.large_outputs)} outputs over ${num(e.large_output_threshold)} characters` : "Unavailable"}</td><td>Inspect the largest outputs below. Narrow searches and return selected fields when full output is unnecessary.</td></tr>
      <tr><th>Repeated browser docs</th><td>${e.outputs_available ? `${e.browser_docs.blocks} recognized blocks · ${e.browser_docs.repeated_blocks} exact repeats (${num(e.browser_docs.repeated_chars)} characters)` : "Unavailable"}</td><td>Repeated reference blocks are candidates for demand loading. Required instructions may still need to be repeated.</td></tr>
      <tr><th>Context compactions</th><td>${e.compactions.length} recorded events${e.compactions.length ? `<small>${e.compactions.slice(-8).map(c => date(c.time)).join(" · ")}</small>` : ""}</td><td>Check nearby calls for summarization or reloading context. Timing alone does not attribute their cost to compaction.</td></tr>
    </tbody></table></div><p class="hint">Text sizes are characters, not billed tokens; images are excluded. ${e.measured_outputs}/${e.output_count} outputs have a supported text format. Browser documentation detection covers recognized standalone reference blocks only. Missing historical records cannot be reconstructed.</p>
    ${e.largest_outputs.length ? `<h3>Largest tool outputs</h3><div class="table-wrap"><table><thead><tr><th>Time</th><th>Tool category</th><th>Text characters</th></tr></thead><tbody>${e.largest_outputs.map(o => `<tr><td>${date(o.time)}</td><td>${esc(o.tool)}</td><td>${num(o.chars)}</td></tr>`).join("")}</tbody></table></div>` : ""}`);
  const expensive = panel("Most expensive calls", "Top 5 across all matching calls, including calls older than the latest page", d.expensive_requests.length ? `<div class="table-wrap"><table class="expensive-table"><thead><tr><th>Time / request</th><th>Model / outcome</th><th>Input / output tokens</th><th>Known cost</th></tr></thead><tbody>${d.expensive_requests.map(r => `<tr><td><button class="text-button" data-request="${esc(r.id)}">${date(r.time)} →</button><small>${esc(r.id.slice(0, 8))}</small></td><td>${esc(r.actual_model)}<small>${esc(r.outcome)}</small></td><td>${num(r.usage.input_tokens)} / ${num(r.usage.output_tokens)}<small>${num(r.usage.cached_input_tokens)} cache read</small></td><td>${money(r.cost, data)}</td></tr>`).join("")}</tbody></table></div>` : '<p class="hint">No matching calls have a known cost.</p>');
  return cost + local + expensive;
}
