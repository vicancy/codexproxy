const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const num = (v, n = 1) => v === null || v === undefined ? "—" : new Intl.NumberFormat("en-US", { maximumFractionDigits: n }).format(v);
const compact = v => v === null || v === undefined ? "—" : new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
const pct = (a, b) => b > 0 && a !== null ? `${num(a / b * 100)}%` : "—";
const money = (d, n) => n === null || n === undefined ? "Unpriced" : `${d.settings.currency} ${num(n, n < 1 ? 4 : 2)}`;
const when = n => new Date(n).toLocaleString("en-GB", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const seconds = n => n === null ? "—" : `${num(n / 1000)}s`;
const colors = { input_uncached: "#187b66", input_cached: "#8ebea7", input_write: "#caa164", input_unknown: "#b8bfbc", output: "#7297bd", completed: "#8ebea7", limited: "#c9864b", aborted: "#b8bfbc", errors: "#bc6558", other: "#aaa6bb" };
const names = { input_uncached: "Input (excluding cache writes)", input_cached: "Cache read", input_write: "Cache write", input_unknown: "Unknown input details", output: "Output (includes reasoning)", completed: "Succeeded", limited: "Rate limited", aborted: "Disconnected / cancelled", errors: "Other errors", other: "Other" };
const empty = msg => `<div class="insight-empty">${esc(msg)}</div>`;
const panel = (title, sub, body, foot = "", action = "") => `<section class="panel insight-panel"><div class="panel-head"><h2>${esc(title)}<small>${esc(sub)}</small></h2>${action}</div>${body}${foot ? `<p class="insight-foot">${foot}</p>` : ""}</section>`;
const legend = keys => `<div class="legend">${keys.map(k => `<span><svg width="8" height="8" aria-hidden="true"><rect width="8" height="8" rx="2" fill="${colors[k]}"/></svg> ${names[k]}</span>`).join("")}</div>`;
const svg = (title, body, height = 255) => `<svg class="insight-svg" viewBox="0 0 560 ${height}" role="img" aria-label="${esc(title)}">${body}</svg>`;
const text = (x, y, value, anchor = "start", extra = "") => `<text x="${x}" y="${y}" text-anchor="${anchor}" ${extra}>${esc(value)}</text>`;
const line = (x1, y1, x2, y2, extra = "") => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${extra}/>`;
const title = value => `<title>${esc(value)}</title>`;

export function renderInsightHighlights(d, compactView = false) {
  const i = d.insights, c = i.cost, input = c.total === null ? null : c.total - c.parts.output;
  const mainInputs = Object.entries(c.parts).filter(([k]) => k !== "output").sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).slice(0, 2)
    .map(([k, value]) => `${names[k]} ${money(d, value)}`).join(" · ");
  const highlights = [
    ["Input share of cost", pct(input, c.total), "spent on input", `${mainInputs}. Coverage: ${c.count}/${d.summary.requests} requests.`],
    ["Cache price difference", money(d, c.cache_delta === null ? null : Math.abs(c.cache_delta)), c.cache_delta < 0 ? "above the uncached baseline" : "below the uncached baseline", `Pricing the same tokens at ordinary input rates gives ${money(d, c.no_cache_total)}. A rate comparison, not actual bill savings.`],
    ["Cost concentration", pct(i.concentration.cost, c.total), "from the most expensive calls", `The ${i.concentration.count} most expensive requests cost ${money(d, i.concentration.cost)}. Start by inspecting their context and output.`]
  ];
  return `<div class="insight-intro"><div><span class="insight-eyebrow">WHAT THE DATA SAYS</span><h2>${compactView ? "What this usage reveals" : "Find your cost drivers"}</h2></div>${compactView ? '<button class="button" data-go="insights">Open usage insights ↗</button>' : `<span class="muted">Updates with the active filters</span>`}</div><div class="insight-highlights">${highlights.map(([label, value, meaning, detail]) => `<article><span>${esc(label)}</span><strong>${esc(value)} <small>${esc(meaning)}</small></strong><p>${esc(detail)}</p></article>`).join("")}</div>`;
}

function costComposition(d) {
  const c = d.insights.cost, keys = Object.keys(colors).slice(0, 5).filter(k => c.parts[k] > 0);
  if (c.total === null) return panel("01 / Where does the cost go?", "Estimated cost by token type", empty("No priced requests match these filters"));
  let offset = 0;
  const stack = keys.map(k => { const width = c.parts[k] / c.total * 510, x = offset; offset += width;
    return `<rect x="${25 + x}" y="10" width="${width}" height="35" fill="${colors[k]}">${title(`${names[k]}: ${money(d, c.parts[k])} · ${pct(c.parts[k], c.total)}`)}</rect>`; }).join("");
  const compareMax = Math.max(c.no_cache_total, c.total, 0.001);
  const compare = svg("Cached vs. uncached reference cost", text(25, 22, "Uncached baseline") + text(535, 22, money(d, c.no_cache_total), "end")
    + `<rect x="25" y="32" width="${510 * c.no_cache_total / compareMax}" height="15" rx="3" fill="#dce3de"/>`
    + text(25, 73, "With observed cache reads") + text(535, 73, money(d, c.total), "end")
    + `<rect x="25" y="83" width="${510 * c.total / compareMax}" height="15" rx="3" fill="#187b66"/>`, 112);
  return panel("01 / Where does the cost go?", "Same priced requests · recalculated at current rates", svg("Cost composition", stack, 55)
    + `<div class="cost-key-list">${keys.map(k => `<div>${legend([k])}<b>${money(d, c.parts[k])}</b><span>${pct(c.parts[k], c.total)}</span></div>`).join("")}</div>` + compare,
    `Even a high cache hit rate can produce substantial read costs. This comparison holds context length, output and pricing tier constant. Coverage: ${c.count}/${d.summary.requests} requests.`, '<button class="text-button" data-go="settings">Price sources ↗</button>');
}

function sessionSpend(d) {
  const s = d.insights.session_spend, rows = s.rows.filter(r => r.cost !== null), max = Math.max(0.001, ...rows.map(r => r.cost));
  let cumulative = 0;
  const bars = rows.map((r, index) => { cumulative += r.cost; return `<div class="spend-row"><div><button class="name-button" data-session="${esc(r.key)}" title="${esc(r.title)}">${index + 1}. ${esc(r.title)}</button><b>${money(d, r.cost)}</b></div><div class="spend-track"><span data-width="${r.cost / max * 100}"></span></div><small>${r.requests} calls · average cost ${money(d, r.priced ? r.cost / r.priced : null)} · ${r.priced}/${r.requests} priced · cumulative ${pct(cumulative, s.associated_cost)}</small></div>`; }).join("");
  return panel("03 / Which sessions deserve a closer look?", "Top 5 by known cost · click for session details", rows.length ? bars : empty("No linked sessions with known cost"),
    `The top three sessions account for <b>${pct(s.top3_cost, s.associated_cost)}</b> of attributed cost (${money(d, s.associated_cost)}). Unattributed requests cost ${money(d, s.unattributed_cost)} and are excluded from session rankings.`);
}

function contextGrowth(d, options) {
  const contexts = d.insights.contexts, s = contexts.find(s => s.key === options.session) ?? contexts[0];
  if (!s) return panel("02 / Are longer sessions getting costlier?", "Observed call order within the selected range", empty("Context and per-call cost trends appear once sessions are linked"));
  const metric = options.metric === "cost" ? "cost" : "input", label = metric === "cost" ? "Average cost per call" : "Average input tokens";
  const fmt = v => metric === "cost" ? money(d, v) : compact(v);
  const points = s.points, max = Math.max(metric === "cost" ? 0.001 : 1, ...points.map(p => p[metric] ?? 0));
  const x = p => 62 + (s.count > 1 ? ((p.first + p.last) / 2 - 1) / (s.count - 1) : 0.5) * 470;
  const y = value => 205 - value / max * 164;
  let body = text(62, 17, label), segment = [];
  const flush = () => { if (segment.length) body += `<polyline points="${segment.join(" ")}" fill="none" stroke="#187b66" stroke-width="2.5"/>`; segment = []; };
  for (let i = 0; i <= 4; i++) { const value = max * i / 4; body += line(62, y(value), 535, y(value), 'class="grid-line"') + text(54, y(value) + 4, metric === "cost" ? num(value, 3) : compact(value), "end"); }
  for (const p of points) { if (p[metric] === null) flush(); else segment.push(`${x(p)},${y(p[metric])}`); } flush();
  for (const p of points) if (p[metric] !== null) body += `<circle tabindex="0" cx="${x(p)}" cy="${y(p[metric])}" r="4" fill="#187b66">${title(`Observed calls ${p.first}–${p.last} · input ${num(p.input, 0)} (${p.input_count} samples) · cost per call ${money(d, p.cost)} (${p.priced} priced)`)}</circle>`;
  body += text(62, 229, "Call 1") + text(532, 229, `Observed call ${s.count}`, "end");
  const ratio = metric === "cost" ? s.cost_growth : s.input_growth;
  const controls = `<div class="insight-controls"><label>Session<select id="insight-session">${contexts.map(c => `<option value="${esc(c.key)}" ${c.key === s.key ? "selected" : ""}>${esc(c.title)}</option>`).join("")}</select></label><label>Metric<select id="insight-metric"><option value="input" ${metric === "input" ? "selected" : ""}>Input context</option><option value="cost" ${metric === "cost" ? "selected" : ""}>Cost per call</option></select></label></div>`;
  return panel("02 / Are longer sessions getting costlier?", "Top 12 sessions by call count · switch metrics below", controls + svg("Session context or cost per call over time", body)
    + `<div class="context-compare"><span>First ${s.edge_calls} calls <b>${fmt(s.head[metric])}</b></span><span>Last ${s.edge_calls} calls <b>${fmt(s.tail[metric])}</b></span><span>Last / first <b>${ratio === null ? "Insufficient data" : `${num(ratio, 2)}×`}</b></span></div>`,
    `Includes ${s.count} observed calls, grouped into up to ${Math.ceil(s.count / 40)} calls per point. Missing values remain gaps. The chart starts at the log window, not necessarily the session start. Task changes, model switches and context compaction can affect the curve.`);
}

function costOutput(d) {
  const s = d.insights.density, concentration = d.insights.concentration;
  if (!s.count) return panel("04 / How much output does each dollar buy?", "Cost × output density · all valid samples", empty("No requests with both cost and output usage"));
  const maxCount = Math.max(1, ...s.cells.map(c => c.count));
  let body = text(57, 16, "Output tokens (includes reasoning)");
  for (let i = 0; i <= 4; i++) {
    const x = 62 + i / 4 * 470, y = 207 - i / 4 * 170;
    body += line(x, 37, x, 207, 'class="grid-line"') + line(62, y, 532, y, 'class="grid-line"')
      + text(x, 226, num(Math.expm1(Math.log1p(s.max_cost * 1000) * i / 4) / 1000, 3), "middle")
      + text(54, y + 4, compact(Math.expm1(Math.log1p(s.max_output) * i / 4)), "end");
  }
  for (const c of s.cells) body += `<rect tabindex="0" x="${62 + c.column / 18 * 470}" y="${207 - (c.row + 1) / 14 * 170}" width="${470 / 18 - 1}" height="${170 / 14 - 1}" rx="2" fill="#187b66" opacity="${0.18 + 0.82 * Math.log1p(c.count) / Math.log1p(maxCount)}">${title(`${c.count} requests · cost ${money(d, c.cost_min)}–${money(d, c.cost_max)} · output ${num(c.output_min, 0)}–${num(c.output_max, 0)} tokens · duration P50 ${seconds(c.duration_p50)}`)}</rect>`;
  body += text(532, 250, `Cost per call (${d.settings.currency}) →`, "end");
  return panel("04 / How much output does each dollar buy?", "Log(1+x) axes · darker cells contain more requests", svg("Request density by estimated cost and output tokens", body, 263),
    `All ${s.count} valid requests included; no sampling. The most expensive ${concentration.count} account for ${pct(concentration.cost, d.insights.cost.total)} of cost. Bottom-right calls cost more and produce less output; inspect them below. Output length does not measure task quality.`);
}

function latency(d) {
  const bands = d.insights.durations, n = bands.reduce((a, b) => a + b.count, 0), max = Math.max(1, ...bands.map(b => b.count));
  const labels = ["<1s", "1–5s", "5–15s", "15–30s", "30–60s", "1–2m", "≥2m"];
  let body = "";
  for (let i = 0; i <= 3; i++) { const y = 201 - i / 3 * 151; body += line(47, y, 540, y, 'class="grid-line"') + text(38, y + 4, num(max * i / 3, 0), "end"); }
  bands.forEach((b, i) => {
    const x = 60 + i * 69, success = b.completed / max * 151, other = b.other / max * 151;
    body += `<g tabindex="0">${title(`${labels[i]} · ${b.count} requests · ${pct(b.count, n)} · succeeded ${b.completed} · other outcomes ${b.other}`)}<rect x="${x}" y="${201 - success}" width="38" height="${success}" rx="2" fill="#8ebea7"/><rect x="${x}" y="${201 - success - other}" width="38" height="${other}" rx="2" fill="#bc6558"/></g>`
      + text(x + 19, 223, labels[i], "middle") + text(x + 19, 191 - success - other, b.count, "middle");
  });
  const slow = bands.slice(4).reduce((n, b) => n + b.count, 0);
  return panel("05 / Where are the slow requests?", `${n} timed requests · P50 ${seconds(d.summary.duration_p50)} / P95 ${seconds(d.summary.duration_p95)}`, n ? svg("Request duration distribution", body, 242) : empty("No request durations in this window"),
    `<b>${pct(slow, n)}</b> of requests take at least 30 seconds. Green means success; red covers other outcomes. Duration includes queueing, network and reasoning. Missing historical first-text latency is not inferred.`);
}

function reliability(d) {
  const rows = d.insights.reliability, keys = ["completed", "limited", "errors", "aborted", "other"];
  const max = Math.max(1, ...rows.map(r => r.count));
  let body = "";
  for (let i = 0; i <= 3; i++) { const y = 196 - i / 3 * 145; body += line(48, y, 536, y, 'class="grid-line"') + text(40, y + 4, num(max * i / 3, 0), "end"); }
  rows.forEach((r, i) => {
    const slots = (rows.at(-1).time - rows[0].time) / d.insights.bucket + 1;
    const width = Math.min(40, 470 / slots - 2), x = 60 + ((r.time - rows[0].time) / d.insights.bucket + 0.5) / slots * 470 - width / 2;
    let y = 196;
    body += `<g tabindex="0">${title(`${when(r.time)} · ${r.count} requests · ${keys.map(k => `${names[k]} ${r[k]}`).join(" · ")} · rate limited ${pct(r.limited, r.count)}`)}`;
    for (const k of keys) { const height = r[k] / max * 145; y -= height; body += `<rect x="${x}" y="${y}" width="${Math.max(1, width)}" height="${height}" fill="${colors[k]}"/>`; }
    body += "</g>";
  });
  if (rows.length) body += text(49, 220, when(rows[0].time)) + text(535, 220, when(rows.at(-1).time), "end");
  const peak = [...rows].sort((a, b) => b.limited - a.limited)[0], failed = d.insights.cost.non_success;
  return panel("06 / When do rate limits hit?", "Mutually exclusive outcomes · each request counted once", legend(keys) + (rows.length ? svg("Request outcomes over time", body, 240) : empty("No requests in this window")),
    `${peak?.limited ? `${when(peak.time)}: ${peak.limited} rate-limited requests (${pct(peak.limited, peak.count)} of the interval). ` : "No rate limits observed in this window. "}Known cost of unsuccessful requests: ${money(d, failed.cost)} (${failed.priced}/${failed.requests} priced). Failed requests without usage are not treated as free.`);
}

export function renderModelChart(d) {
  const rows = d.insights.models.filter(m => m.actual_model && m.paired > 0);
  if (!rows.length) return "";
  const maxX = Math.max(0.001, ...rows.map(m => m.cost_p50)) * 1.2, maxY = Math.max(1, ...rows.map(m => m.duration_p50)) * 1.2;
  const palette = ["#187b66", "#c9864b", "#7297bd", "#ad769b", "#7b8955"];
  let body = text(64, 18, "Duration P50 (seconds) ↑");
  for (let i = 0; i <= 4; i++) { const x = 64 + i / 4 * 468, y = 206 - i / 4 * 162;
    body += line(x, 44, x, 206, 'class="grid-line"') + line(64, y, 532, y, 'class="grid-line"')
      + text(x, 224, num(maxX * i / 4, 3), "middle") + text(55, y + 4, num(maxY * i / 4000, 1), "end"); }
  rows.forEach((m, i) => { body += `<circle tabindex="0" cx="${64 + m.cost_p50 / maxX * 468}" cy="${206 - m.duration_p50 / maxY * 162}" r="${6 + 12 * Math.sqrt(m.paired / Math.max(...rows.map(r => r.paired)))}" fill="${palette[i % palette.length]}" fill-opacity=".65" stroke="white" stroke-width="2">${title(`${m.actual_model} · ${m.provider} · ${m.paired} paired samples · cost per call P50 ${money(d, m.cost_p50)} · duration P50 ${seconds(m.duration_p50)}`)}</circle>`; });
  body += text(532, 251, `Cost per call P50 (${d.settings.currency}) →`, "end");
  const links = `<div class="model-chart-keys">${rows.map((m, i) => `<button class="button" data-insight-model="${esc(m.key)}"><svg width="8" height="8"><circle cx="4" cy="4" r="4" fill="${palette[i % palette.length]}"/></svg> ${esc(m.actual_model)} · ${esc(m.provider)} · n=${m.paired}${m.paired < 20 ? " (small sample)" : ""}</button>`).join("")}</div>`;
  return panel("Cost and duration on the same samples", "Lower-left means cheaper and faster · bubble size shows sample count", svg("Model cost and duration comparison", body, 265) + links,
    "Both medians use requests with known cost and duration. Tasks, input lengths and reasoning effort may differ between models. Samples below 20 are flagged; this is not a quality ranking. Click a model to filter." );
}

function outliers(d) {
  const rows = d.insights.outliers;
  return panel("Start with these expensive requests", "Top 8 by cost under the current filters · click a timestamp for metadata", rows.length ? `<div class="table-wrap"><table><thead><tr><th>Time / model</th><th>Session</th><th>Estimated cost</th><th>Total input / cache read</th><th>Output / duration</th></tr></thead><tbody>${rows.map(r => `<tr><td><button class="name-button" data-request="${esc(r.id)}">${when(r.time)}</button><small>${esc(r.actual_model)}</small></td><td>${r.session_key ? `<button class="name-button" data-session="${esc(r.session_key)}">${esc(r.session_title ?? r.session_key)}</button>` : "Unattributed"}</td><td>${money(d, r.cost)}</td><td>${compact(r.usage.input_tokens)}<small>Cached ${compact(r.usage.cached_input_tokens)}</small></td><td>${compact(r.usage.output_tokens)}<small>${seconds(r.duration_ms)}</small></td></tr>`).join("")}</tbody></table></div>` : empty("No priced requests in this range"));
}

export function renderInsights(d, options = {}) {
  return renderInsightHighlights(d) + `<div class="insights-grid">${costComposition(d)}${contextGrowth(d, options)}${sessionSpend(d)}${costOutput(d)}${latency(d)}${reliability(d)}</div>` + outliers(d);
}
