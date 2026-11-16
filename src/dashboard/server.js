import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { aggregate, diagnoseSession, estimateCost, inputBreakdown, modelKey, validateRates } from "./metrics.js";
import { createPublicPricing } from "./pricing.js";
import { buildInsights } from "./insights.js";
import { buildCompletionComparison } from "./comparison.js";
import { buildEffortComparison } from "./effort.js";

const publicDir = fileURLToPath(new URL("../../dashboard/", import.meta.url));
const ranges = { "1h": 3600000, "24h": 86400000, "7d": 7 * 86400000, "30d": 30 * 86400000, all: Infinity };
const sessionPattern = /^(session:[a-f\d-]{36}|cache:[a-f\d]{64})$/i;
const defaults = { currency: "USD", rates: [], public_prices: true };

export function createDashboardServer({ store, journal, sessions, pricing = createPublicPricing(store) }) {
  const withPricing = settings => ({ ...settings, public_prices: settings.public_prices ?? settings.currency === "USD", public_pricing: pricing.snapshot() });
  return http.createServer(async (req, res) => {
    const reply = (code, data, type = "application/json; charset=utf-8") => {
      res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer", "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
      res.end(type.startsWith("application/json") ? JSON.stringify(data) : data);
    };
    try {
      // Loopback binding plus Host/Origin checks prevent other websites from reading or changing local data.
      if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? "")) return reply(403, { error: "Local access only" });
      const origin = `http://${req.headers.host}`;
      if ((req.headers.origin && req.headers.origin !== origin) || req.headers["sec-fetch-site"] === "cross-site") return reply(403, { error: "Same-origin access only" });
      const url = new URL(req.url, origin);
      const settings = withPricing(store.get("settings", defaults));
      if (req.method === "GET" && ["/", "/app.js", "/comparison.js", "/effort.js", "/review.js", "/insights.js", "/style.css", "/insights.css"].includes(url.pathname)) {
        const filename = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        const types = { "index.html": "text/html; charset=utf-8", "app.js": "text/javascript; charset=utf-8", "insights.js": "text/javascript; charset=utf-8", "style.css": "text/css; charset=utf-8", "insights.css": "text/css; charset=utf-8" };
        return reply(200, await readFile(join(publicDir, filename)), ["review.js", "comparison.js", "effort.js"].includes(filename) ? types["app.js"] : types[filename]);
      }
      if (req.method === "GET" && url.pathname === "/api/settings") return reply(200, settings);
      if (req.method === "POST" && url.pathname === "/api/prices/refresh") {
        if (req.headers["content-type"] !== "application/json" || req.headers["x-dashboard-request"] !== "1") return reply(403, { error: "JSON dashboard request required" });
        return reply(200, await pricing.refresh({ force: true }));
      }
      if (req.method === "PUT" && ["/api/settings", "/api/annotation"].includes(url.pathname)) {
        if (req.headers["content-type"] !== "application/json" || req.headers["x-dashboard-request"] !== "1") return reply(403, { error: "JSON dashboard request required" });
        const chunks = []; let bytes = 0;
        for await (const chunk of req) { bytes += chunk.length; if (bytes > 64000) return reply(413, { error: "Request too large" }); chunks.push(chunk); }
        const body = Buffer.concat(chunks).toString("utf8");
        let data;
        try { data = JSON.parse(body); } catch { return reply(400, { error: "Invalid JSON" }); }
        if (url.pathname === "/api/settings") {
          let next;
          try { next = validateRates(data); } catch (error) { return reply(400, { error: error.message }); }
          store.set("settings", next); return reply(200, withPricing(next));
        }
        if (!data || !sessionPattern.test(data.key) || !["unrated", "in_progress", "resolved", "failed"].includes(data.outcome) ||
          typeof data.category !== "string" || data.category.length > 80) return reply(400, { error: "Invalid session annotation" });
        await sessions.refresh();
        const exists = store.rows().some(r => sessions.enrich(r).session_key === data.key);
        if (!exists) return reply(404, { error: "Session not found" });
        const annotation = { outcome: data.outcome, category: data.category.trim(), updated_at: new Date().toISOString() };
        store.annotate(data.key, annotation); return reply(200, annotation);
      }
      if (req.method !== "GET" || !["/api/data", "/api/comparison", "/api/requests", "/api/session"].includes(url.pathname)) return reply(404, { error: "Not found" });
      const range = url.searchParams.get("range") ?? "24h";
      if (!Object.hasOwn(ranges, range)) return reply(400, { error: "Invalid range" });
      const now = Date.now(), since = Math.max(0, now - ranges[range]);
      await sessions.refresh();
      if (url.pathname === "/api/comparison") {
        const collected = store.rows();
        if (collected.length > 100000) return reply(200, { unavailable: "Comparison needs complete collected sessions, but the 100,000-record read limit was reached. No partial-session comparison is shown." });
        return reply(200, { ...buildCompletionComparison(collected.map(sessions.enrich), settings, store.annotations(), {
          since, until: now, clientApp: url.searchParams.get("client_app"), provider: url.searchParams.get("provider"),
          model: url.searchParams.get("model"), category: url.searchParams.has("category") ? url.searchParams.get("category") : null
        }), currency: settings.currency, public_prices: settings.public_prices });
      }
      const all = store.rows(since).map(sessions.enrich);
      const limited = all.length > 100000;
      if (limited) all.length = 100000;
      const provider = url.searchParams.get("provider"), model = url.searchParams.get("model"), key = url.searchParams.get("session");
      const clientApp = url.searchParams.get("client_app");
      const rows = all.filter(r => (!clientApp || r.client_app === clientApp) && (!provider || r.provider === provider) && (!model || modelKey(r) === model) &&
        (!key || (key === "unattributed" ? !r.session_key : r.session_key === key)));
      if (url.pathname === "/api/requests") {
        const page = Math.max(0, Math.floor(Number(url.searchParams.get("page")) || 0));
        return reply(200, { total: rows.length, page, rows: rows.slice(page * 50, (page + 1) * 50).map(r => ({ ...r, usage: inputBreakdown(r.usage), cost: estimateCost(r, settings) })) });
      }
      if (url.pathname === "/api/session") {
        if (!sessionPattern.test(key)) return reply(400, { error: "Invalid session" });
        // Rollout counts describe the session/time range, independent of app/provider/model filtering.
        return reply(200, { ...await sessions.detail(key, since, now), diagnostics: diagnoseSession(rows, settings, { requests: true }), model_filtered: Boolean(clientApp || provider || model) });
      }
      return reply(200, { ...aggregate(rows, settings, store.annotations(), now), insights: buildInsights(rows, settings, now),
        effort_comparison: buildEffortComparison(rows, settings), settings,
        generated_at: now, since, range, limited,
        source: { ...journal.status, stored_requests: store.count(), sessions: sessions.status() },
        options: { client_apps: [...new Set(all.map(r => r.client_app))].sort(),
          providers: [...new Set(all.map(r => r.provider))].sort(),
          models: [...new Map(all.map(r => [modelKey(r), { key: modelKey(r), provider: r.provider, actual_model: r.actual_model, requested_model: r.requested_model }])).values()] }
      });
    } catch { if (!res.headersSent) reply(500, { error: "Unable to read dashboard data. Check the service logs and local storage." }); else res.end(); }
  });
}
