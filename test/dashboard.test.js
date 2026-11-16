import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { normalizeRecord, summarize, aggregate, estimateCost, validateRates } from "../src/dashboard/metrics.js";
import { openStore } from "../src/dashboard/store.js";
import { createSessionIndex } from "../src/dashboard/sessions.js";
import { readSessionMetadata } from "../src/dashboard/session-metadata.js";
import { createDashboardServer } from "../src/dashboard/server.js";

const settings = { currency: "USD", rates: [{ provider: "azure", model: "actual-model", input: 10, cached: 1, output: 20 }] };
function record(extra = {}) {
  return { request_id: randomUUID(), event: "request.completed", method: "POST", path: "/openai/v1/responses",
    timestamp: new Date().toISOString(), started_at: new Date(Date.now() - 1000).toISOString(), provider: "azure", duration_ms: 1000,
    outcome: "completed", request: { model: "alias", secret: "PRIVATE PROMPT" }, response: { model: "actual-model", status_code: 200,
      usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 }, secret: "PRIVATE RESPONSE" }, ...extra };
}
test("persistent ingestion deduplicates completion IDs, ignores unrelated events/routes and allowlists data", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dashboard-test-"));
  const path = join(dir, "usage.sqlite"); let store = openStore(path);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const r = record(); store.ingest(r, "cursor1"); store.ingest(r, "cursor2");
  for (const change of [{ event: "request.started" }, { method: "GET" }, { path: "/models" }, { request_id: "invalid" }, { timestamp: "bad" }]) store.ingest(record(change));
  assert.equal(store.count(), 1); assert.equal(store.get("cursor"), "cursor2");
  assert.doesNotMatch(JSON.stringify(store.rows()), /PRIVATE|secret/);
  store.set("settings", settings); store.annotate("session:x", { outcome: "resolved" }); store.close();
  store = openStore(path);
  assert.equal(store.count(), 1); assert.deepEqual(store.get("settings"), settings);
  assert.equal(store.annotations()["session:x"].outcome, "resolved");
});

test("usage missing is unknown, subsets are not added twice, coverage and cost exclude missing data", () => {
  const known = normalizeRecord(record());
  const unknown = normalizeRecord(record({ response: {} }));
  assert.equal(estimateCost(known, settings), 0.0048);
  assert.equal(estimateCost(unknown, settings), null);
  const summary = summarize([known, unknown], settings);
  assert.equal(summary.tokens.total_tokens.value, 1100);
  assert.deepEqual(summary.tokens.input_tokens, { value: 1000, count: 1 });
  assert.equal(summary.usage_count, 1); assert.equal(summary.priced_count, 1);
  assert.equal(summary.cache_ratio, 0.8); assert.equal(summary.cost, 0.0048);
  assert.deepEqual(summary.tokens.uncached_input_tokens, { value: 200, count: 1 });
  assert.deepEqual(summary.input_breakdown, { cached: 800, uncached: 200, unclassified: 0, count: 1 });
  assert.equal(summarize([unknown], settings).tokens.input_tokens.value, null);
  const noCache = { ...known, usage: { ...known.usage, cached_input_tokens: null } };
  const legacy = { ...known, usage: { ...known.usage } }; delete legacy.usage.uncached_input_tokens;
  const mixed = summarize([legacy, noCache, unknown], settings);
  assert.deepEqual(mixed.tokens.uncached_input_tokens, { value: 200, count: 1 });
  assert.deepEqual(mixed.input_breakdown, { cached: 800, uncached: 200, unclassified: 1000, count: 1 });
  assert.equal(mixed.tokens.input_tokens.value, 2000);
  assert.equal(summarize([{ ...legacy, usage: { ...legacy.usage, cache_write_input_tokens: 20 } }], settings).tokens.uncached_input_tokens.value, 200);
  assert.equal(estimateCost(noCache, settings), null);
  assert.equal(estimateCost(noCache, { ...settings, rates: [{ ...settings.rates[0], cached: 10 }] }), 0.012);
  assert.equal(estimateCost({ ...known, actual_model: null }, settings), null);
  assert.equal(estimateCost({ ...known, usage: { ...known.usage, cache_write_input_tokens: 20 } }, settings), null);
  assert.equal(estimateCost(known, { ...settings, rates: [{ ...settings.rates[0], input: 0, cached: 0, output: 0 }] }), 0);
});

test("legacy Azure attribution works for imported logs and persisted unknown rows without rewriting history", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dashboard-attribution-")), path = join(dir, "usage.sqlite");
  let store = openStore(path);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const old = { ...normalizeRecord(record()), provider: "unknown" };
  delete old.provider_source; delete old.client_app; delete old.client_app_source;
  store.close();
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO requests VALUES (?,?,?)").run(old.id, old.time, JSON.stringify(old)); db.close();
  store = openStore(path);
  store.ingest(record({ provider: undefined }));
  store.ingest(record({ provider: "github-copilot", client_app: "codex", client_app_source: "originator" }));
  store.ingest(record({ provider: "unknown", provider_source: "config", client_app: "unknown" }));
  const rows = store.rows(), legacy = rows.filter(r => r.provider_source === "legacy_default");
  assert.equal(legacy.length, 2);
  assert.ok(legacy.every(r => r.provider === "azure" && r.client_app === "unknown"));
  assert.equal(estimateCost(legacy[0], settings), 0.0048);
  assert.equal(rows.find(r => r.client_app === "codex").provider, "github-copilot");
  assert.equal(rows.filter(r => r.provider === "unknown").length, 1);
  store.close(); store = openStore(path);
  assert.equal(store.rows().find(r => r.id === old.id).provider_source, "legacy_default");
  const saved = new DatabaseSync(path, { readOnly: true });
  assert.equal(JSON.parse(saved.prepare("SELECT record FROM requests WHERE id=?").get(old.id).record).provider, "unknown");
  saved.close();
});

test("archived sessions default to completed, manual results override, and restoring follows the live state", () => {
  const row = { ...normalizeRecord(record()), session_key: "session:one", session_archived: true };
  const auto = aggregate([row], settings, { "session:one": { outcome: "unrated", category: "fix" } });
  assert.equal(auto.sessions[0].archived, true); assert.equal(auto.sessions[0].annotation.source, "archive");
  assert.equal(auto.sessions[0].annotation.manual_outcome, "unrated"); assert.equal(auto.sessions[0].annotation.category, "fix");
  assert.equal(auto.efficiency.resolved, 1); assert.equal(auto.efficiency.cost_per_resolved, 0.0048);
  const override = aggregate([row], settings, { "session:one": { outcome: "failed" } });
  assert.equal(override.efficiency.resolved, 0); assert.equal(override.sessions[0].annotation.source, "manual");
  const restored = aggregate([{ ...row, session_archived: false }], settings);
  assert.equal(restored.efficiency.resolved, 0); assert.equal(restored.sessions[0].annotation.outcome, "unrated");
  assert.equal(aggregate([{ ...row, session_archived: false }], settings, { "session:one": { outcome: "resolved" } }).efficiency.resolved, 1);
});

test("session metadata detects archives without file moves, keeps titles, prefers the current DB and respects restores", async t => {
  const home = await mkdtemp(join(tmpdir(), "dashboard-archives-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = randomUUID(), oldId = randomUUID(), dirId = randomUUID();
  await mkdir(join(home, "sessions")); await mkdir(join(home, "archived_sessions")); await mkdir(join(home, "sqlite"));
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT, title TEXT, archived INTEGER, archived_at INTEGER, first_user_message TEXT)");
  db.prepare("INSERT INTO threads VALUES (?, ?, 1, 1700000000, ?)").run(id, "Archived title", "PRIVATE PROMPT");
  db.close();
  const oldDb = new DatabaseSync(join(home, "sqlite", "state_5.sqlite"));
  oldDb.exec("CREATE TABLE threads (id TEXT, title TEXT, archived INTEGER)");
  oldDb.prepare("INSERT INTO threads VALUES (?, 'Stale title', 0)").run(id);
  oldDb.prepare("INSERT INTO threads VALUES (?, 'Stale only', 1)").run(oldId); oldDb.close();
  const event = JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_started", turn_id: "one", turn_attribution: { turn_trigger: "composer" } } });
  await writeFile(join(home, "sessions", `rollout-${id}.jsonl`), event);
  await writeFile(join(home, "archived_sessions", `rollout-${dirId}.jsonl`), event);
  const index = createSessionIndex(home, { refreshMs: 0 }); await index.refresh();
  const row = index.enrich({ cache_key: createHash("sha256").update(id).digest("hex") });
  assert.equal(row.session_key, `session:${id}`); assert.equal(row.session_archived, true);
  assert.equal(row.session_title, "Archived title"); assert.equal(row.session_archived_at, 1700000000000);
  assert.doesNotMatch(JSON.stringify(row), /PRIVATE|first_user_message/);
  assert.equal((await index.detail(`session:${id}`)).user_turns, 1);
  assert.equal(index.enrich({ session_id: dirId }).session_archived, true);
  assert.equal(index.enrich({ session_id: oldId }).session_archived, null);
  await writeFile(join(home, "session_index.jsonl"), JSON.stringify({ id, thread_name: "Renamed sidebar title" }) + "\n");
  await index.refresh();
  assert.equal(index.enrich({ session_id: id }).session_title, "Renamed sidebar title");
  assert.equal(index.enrich({ session_id: id }).session_archived, true);
  const writer = new DatabaseSync(join(home, "state_5.sqlite"));
  writer.prepare("UPDATE threads SET archived = 0, archived_at = NULL WHERE id = ?").run(id); writer.close();
  // A restored thread's DB flag wins even if the rollout still lives in the archive directory.
  await writeFile(join(home, "archived_sessions", `rollout-${id}.jsonl`), event);
  await index.refresh(); assert.equal(index.enrich({ session_id: id }).session_archived, false);
  assert.equal(index.enrich({ session_id: id }).session_archived_at, null);
  assert.equal(index.status().archived, 1);
});

test("WSL reads mounted Windows SQLite using a bounded shell-free Windows process", async () => {
  let calls = 0;
  const expected = [{ id: randomUUID(), title: "Archived", archived: 1, archived_at: 1700000000 }];
  const rows = await readSessionMetadata("/mnt/c/Users/example/.codex/state_5.sqlite", { platform: "linux", run: async (file, args, options) => {
    calls++;
    assert.equal(file, "/mnt/c/Program Files/nodejs/node.exe");
    assert.equal(args.at(-1), "C:/Users/example/.codex/state_5.sqlite");
    assert.equal(options.windowsHide, true); assert.equal(options.shell, undefined);
    assert.equal(options.timeout, 10000); assert.match(args[2], /readOnly: true/);
    assert.doesNotMatch(args[2], /first_user_message|SELECT \*/);
    return { stdout: JSON.stringify(expected) };
  } });
  assert.equal(calls, 1); assert.deepEqual(rows, expected);
});

test("returned models, request errors, reused client IDs and explicit session results are separate", () => {
  const client = randomUUID();
  const a = { ...normalizeRecord(record({ client_request_id: client })), session_key: "session:one" };
  const b = { ...normalizeRecord(record({ client_request_id: client, outcome: "response_error", duration_ms: 9000,
    response: { status_code: 200, error: { limit_kind: "tokens" } } })), session_key: "session:one" };
  const c = normalizeRecord(record({ outcome: "client_disconnected", response: { status_code: 200 } }));
  const result = aggregate([a, b, c], settings, { "session:one": { outcome: "resolved" } });
  assert.equal(result.models.length, 2); assert.equal(result.summary.errors, 1);
  assert.equal(result.summary.aborted, 1); assert.equal(result.summary.limited, 1);
  assert.equal(result.summary.reused_client_request_ids, 1); assert.equal(result.summary.session_count, 2);
  assert.equal(result.summary.duration_p95, 9000);
  assert.equal(result.efficiency.resolved, 1); assert.equal(result.efficiency.requests_per_resolved, 2);
  assert.equal(result.efficiency.cost_per_resolved, null);
  assert.equal(aggregate([a], settings).efficiency.resolved, 0);
});

test("rate validation rejects coercions, missing values, duplicate mappings and invalid currencies", () => {
  assert.deepEqual(validateRates(settings), settings);
  for (const change of ["10", null, -1, Infinity]) assert.throws(() => validateRates({ ...settings, rates: [{ ...settings.rates[0], input: change }] }));
  assert.throws(() => validateRates({ ...settings, rates: settings.rates.concat(settings.rates) }));
  assert.throws(() => validateRates({ ...settings, currency: "XYZ" }));
});

test("local session mapping uses exact hashes and counts only attributed user turns and unique tools in range", async t => {
  const home = await mkdtemp(join(tmpdir(), "dashboard-sessions-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = randomUUID(), key = `session:${id}`, now = Date.now();
  await mkdir(join(home, "sessions"));
  await writeFile(join(home, "session_index.jsonl"), JSON.stringify({ id, thread_name: "本机会话 <script>" }) + "\n");
  const line = (type, payload, time = now) => JSON.stringify({ type, payload, timestamp: new Date(time).toISOString() });
  await writeFile(join(home, "sessions", `rollout-${id}.jsonl`), [
    line("event_msg", { type: "task_started", turn_id: "old", turn_attribution: { turn_trigger: "composer" } }, now - 20000),
    line("event_msg", { type: "task_started", turn_id: "one", turn_attribution: { turn_trigger: "composer" } }),
    line("event_msg", { type: "task_started", turn_id: "one", turn_attribution: { turn_trigger: "composer" } }),
    line("event_msg", { type: "task_started", turn_id: "two" }),
    line("event_msg", { type: "task_started", turn_id: "three", turn_attribution: { turn_trigger: "automation" } }),
    line("response_item", { type: "function_call", call_id: "tool1", arguments: "PRIVATE" }),
    line("response_item", { type: "function_call", call_id: "tool1", arguments: "PRIVATE" }),
    line("response_item", { type: "custom_tool_call", call_id: "tool2", input: "PRIVATE" }),
    line("response_item", { type: "message", role: "user", content: "PRIVATE" })
  ].join("\n"));
  const index = createSessionIndex(home); await index.refresh();
  const row = normalizeRecord(record({ request: { conversation_key_sha256: createHash("sha256").update(id).digest("hex") } }));
  assert.equal(index.enrich(row).session_key, key);
  assert.equal(index.enrich(row).session_source, "cache_key_matches_session_id");
  assert.equal(index.enrich(row).client_app, "codex");
  assert.equal(index.enrich(row).client_app_source, "session_metadata");
  assert.equal(index.enrich({ ...row, client_app: "github-copilot", client_app_source: "explicit_header" }).client_app, "github-copilot");
  assert.equal(index.enrich({ ...row, session_id: randomUUID() }).client_app, "unknown");
  assert.equal(index.enrich({ ...row, cache_key: null }).session_key, null);
  const detail = await index.detail(key, now - 5000, now + 1000);
  assert.equal(detail.agent_turns, 3); assert.equal(detail.user_turns, 1); assert.equal(detail.unknown_trigger_turns, 1);
  assert.equal(detail.other_turns, 1); assert.equal(detail.tool_calls, 2);
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE/);
  assert.equal((await index.detail(`session:${randomUUID()}`)).available, false);
  await writeFile(join(home, "sessions", `rollout-${id}.jsonl`), line("response_item", { type: "message", role: "user" }));
  assert.equal((await index.detail(key)).available, false);
});

test("dashboard HTTP filters, pagination, local access, durable settings and annotations", async t => {
  const store = openStore(":memory:"), sessions = createSessionIndex(null), id = randomUUID();
  for (let i = 0; i < 53; i++) store.ingest(record({ client_session_id: id, client_app: i < 30 ? "codex" : "github-copilot", client_app_source: "user_agent" }));
  store.ingest(record({ provider: "github-copilot", client_app: "codex", timestamp: new Date(Date.now() - 2 * 86400000).toISOString() }));
  const server = createDashboardServer({ store, sessions, journal: { status: { state: "following" } } });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); store.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = path => fetch(base + path);
  const data = await (await get("/api/data")).json();
  assert.equal(data.summary.requests, 53); assert.equal(data.sessions.length, 1);
  assert.equal(data.insights.contexts[0].count, 53);
  assert.equal((await (await get("/api/data?range=all&provider=github-copilot")).json()).summary.requests, 1);
  assert.deepEqual(data.options.client_apps, ["codex", "github-copilot"]);
  assert.deepEqual(data.models[0].client_apps, ["codex", "github-copilot"]);
  assert.deepEqual(data.routes.map(r => [r.client_app, r.provider, r.requests]), [["codex", "azure", 30], ["github-copilot", "azure", 23]]);
  const filtered = await (await get("/api/data?range=all&client_app=codex")).json();
  assert.equal(filtered.summary.requests, 31); assert.equal(filtered.routes.length, 2);
  assert.equal((await (await get("/api/data?range=all&client_app=codex&provider=github-copilot")).json()).summary.requests, 1);
  assert.equal((await (await get("/api/data?range=all&client_app=github-copilot&provider=github-copilot")).json()).summary.requests, 0);
  const appRequests = await (await get("/api/requests?client_app=github-copilot&provider=azure")).json();
  assert.equal(appRequests.total, 23); assert.ok(appRequests.rows.every(r => r.client_app === "github-copilot"));
  assert.equal((await (await get(`/api/requests?client_app=codex&model=${encodeURIComponent(data.models[0].key)}`)).json()).total, 30);
  assert.equal((await (await get("/api/requests?page=1")).json()).rows.length, 3);
  assert.equal((await get("/api/data?range=__proto__")).status, 400);
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.get(base + "/api/data", { headers: { Host: "evil.example" } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
  });
  assert.equal(badHostStatus, 403);
  assert.equal((await fetch(base + "/api/data", { headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await fetch(base + "/api/settings", { method: "PUT", body: JSON.stringify(settings) })).status, 403);
  const put = (path, value) => fetch(base + path, { method: "PUT", headers: { "content-type": "application/json", "x-dashboard-request": "1" }, body: JSON.stringify(value) });
  assert.equal((await put("/api/settings", settings)).status, 200);
  assert.equal((await (await get("/api/data")).json()).summary.priced_count, 53);
  assert.equal((await put("/api/annotation", { key: `session:${id}`, outcome: "resolved", category: "修复中文 🛠" })).status, 200);
  assert.equal((await (await get("/api/data")).json()).efficiency.resolved, 1);
  assert.equal((await put("/api/annotation", null)).status, 400);
  const html = await get("/"); assert.equal(html.status, 200);
  assert.match(html.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.equal((await get("/style.css")).status, 200);
  assert.equal((await get("/app.js")).status, 200);
  assert.equal((await get("/insights.js")).status, 200);
  assert.equal((await get("/insights.css")).status, 200);
  assert.equal((await get("/.env")).status, 404);
});
