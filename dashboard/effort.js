const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v, digits = 0) => v == null ? "—" : new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }).format(v);
const seconds = v => v == null ? "—" : `${num(v / 1000, 2)} s`;
const app = v => ({ codex: "Codex", "github-copilot": "GitHub Copilot" })[v] ?? "Unknown app";
const provider = v => ({ azure: "Azure", "github-copilot": "GitHub Copilot" })[v] ?? v;
const metric = (m, n) => `<strong>${num(m.mean, 1)}</strong><small>Median ${num(m.median, 1)}</small><small>${num(m.count)}/${num(n)} calls reported</small>`;

export function renderEffortComparison(data) {
  const { cohorts, requests, known_effort: known } = data.effort_comparison;
  const routes = new Map();
  for (const c of cohorts) {
    const key = JSON.stringify([c.client_app, c.provider, c.actual_model, c.requested_model]);
    if (!routes.has(key)) routes.set(key, []);
    routes.get(key).push(c);
  }
  return `<p class="comparison-scope">Compare <b>thinking level sent to the upstream</b> within each model, client app and provider. Time and route filters apply to every call below. ${num(known)}/${num(requests)} calls have a recorded level.</p>
    <p class="hint">Proxy rules such as Sticky High can change the requested level. Missing levels stay Unknown; they do not mean none or the model default. Each token average uses only calls reporting that counter. Reasoning tokens are included in output.</p>
    ${routes.size ? [...routes.values()].map(cs => {
      const first = cs[0];
      return `<section class="panel comparison-panel effort-panel"><div class="panel-head"><h2>${esc(first.actual_model ?? `${first.requested_model ?? "Unknown model"} · Unconfirmed`)}<small>${esc(app(first.client_app))} → ${esc(provider(first.provider))} · Means per model call, with medians and data coverage</small></h2></div>
        ${cs.filter(c => c.effort !== null).length < 2 ? '<p class="hint">Fewer than two known levels on this route. More levels are needed for a comparison within the same model.</p>' : ""}
        <div class="table-wrap"><table class="effort-table"><thead><tr><th>Thinking level</th><th>Calls / outcome</th><th>Input / call</th><th>Output / call</th><th>Reasoning / call</th><th>Cost / call (${esc(data.settings.currency)})</th><th>Duration</th></tr></thead><tbody>${cs.map(c => `<tr>
          <td><b>${esc(c.effort ?? "Unknown")}</b>${c.requests < 20 ? '<small>Small sample</small>' : ""}</td>
          <td><strong>${num(c.requests)}</strong><small>${num(c.completed)} succeeded · ${num(c.errors)} errors</small><small>${num(c.limited)} rate limited · ${num(c.aborted)} cancelled</small></td>
          <td>${metric(c.tokens.input_tokens, c.requests)}<details><summary>Cache breakdown</summary><small>Uncached mean ${num(c.tokens.uncached_input_tokens.mean, 1)} (${num(c.tokens.uncached_input_tokens.count)}/${num(c.requests)} calls)</small><small>Cache read mean ${num(c.tokens.cached_input_tokens.mean, 1)} (${num(c.tokens.cached_input_tokens.count)}/${num(c.requests)} calls)</small></details></td>
          <td>${metric(c.tokens.output_tokens, c.requests)}</td><td>${metric(c.tokens.reasoning_output_tokens, c.requests)}</td>
          <td><strong>${num(c.mean_cost, 4)}</strong><small>${num(c.priced_count)}/${num(c.requests)} calls priced</small><small>Known total ${num(c.cost, 4)}</small></td>
          <td><strong>P50 ${seconds(c.duration_p50)}</strong><small>P95 ${seconds(c.duration_p95)} · ${num(c.duration_count)}/${num(c.requests)} calls</small><small>First text P50 ${seconds(c.first_text_p50)} · ${num(c.first_text_count)}/${num(c.requests)} calls</small></td>
        </tr>`).join("")}</tbody></table></div>
        <details class="effort-totals"><summary>Observed token totals</summary><div class="table-wrap"><table><thead><tr><th>Level</th><th>Input</th><th>Cache read (part of input)</th><th>Output</th><th>Reasoning (part of output)</th></tr></thead><tbody>${cs.map(c => `<tr><td>${esc(c.effort ?? "Unknown")}</td>${["input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens"].map(k => `<td>${num(c.tokens[k].value)}<small>${num(c.tokens[k].count)}/${num(c.requests)} calls reported</small></td>`).join("")}</tr>`).join("")}</tbody></table></div></details></section>`;
    }).join("") : '<section class="panel"><div class="empty">No model calls match these filters.</div></section>'}
    <p class="hint">These are observed request costs, not a controlled benchmark or cost per completed task. Compare input sizes and cache use alongside level: task difficulty, context length, failures and model defaults can affect consumption. Costs use configured prices; missing data is never treated as zero.</p>`;
}
