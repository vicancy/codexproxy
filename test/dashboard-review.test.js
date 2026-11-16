import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { aggregate, diagnoseSession, normalizeRecord } from "../src/dashboard/metrics.js";
import { createSessionIndex } from "../src/dashboard/sessions.js";
import { renderSessionReview, renderSessionDiagnosis } from "../dashboard/review.js";

const settings = { currency: "USD", rates: [{ provider: "azure", model: "test", input: 10, cached: 1, output: 20 }] };
const row = (input = 1000, outcome = "completed") => ({ ...normalizeRecord({ event: "request.completed", request_id: randomUUID(),
  method: "POST", path: "/openai/v1/responses", timestamp: new Date().toISOString(), provider: "azure", outcome,
  response: { model: "test", usage: { input_tokens: input, cached_input_tokens: input / 2, output_tokens: 100 } } }),
  session_key: "session:test", session_title: '<img src=x onerror="alert(1)">', client_app: "codex" });

test("session cost drivers reconcile, retain missing coverage, and rank expensive calls across the entire range", () => {
  const rows = [row(100000), row(2000, "cancelled"), ...Array.from({ length: 55 }, () => row())];
  rows.push({ ...row(null, "response_error"), usage: { input_tokens: null, cached_input_tokens: null, output_tokens: null } });
  const d = diagnoseSession(rows, settings, { requests: true });
  assert.equal(d.priced_count, 57); assert.equal(d.input_samples, 57);
  assert.equal(d.average_input, 157000 / 57);
  assert.equal(d.expensive_requests[0].id, rows[0].id);
  assert.equal(d.expensive_requests.length, 5);
  assert.ok(Math.abs(Object.entries(d.parts).filter(([k]) => k !== "total").reduce((n, [,v]) => n + v, 0) - d.parts.total) < 1e-10);
  assert.deepEqual(d.unsuccessful, { count: 2, priced_count: 1, cost: 0.013 });
  assert.equal(diagnoseSession([rows.at(-1)], settings).parts.total, null);
  assert.equal(diagnoseSession([rows.at(-1)], settings).unsuccessful.cost, null);
  assert.equal(diagnoseSession([row()], settings).unsuccessful.cost, 0);
  assert.equal(diagnoseSession([], settings).average_input, null);
  const free = diagnoseSession([row()], { ...settings, rates: [{ ...settings.rates[0], input: 0, cached: 0, output: 0 }] });
  assert.equal(free.parts.total, 0); assert.equal(free.average_cost, 0);
});

test("local evidence merges suffix rollouts, deduplicates, respects the time range, excludes images and keeps content private", async t => {
  const home = await mkdtemp(join(tmpdir(), "dashboard-evidence-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "sessions"));
  const id = randomUUID(), other = randomUUID(), now = Date.now();
  const event = (type, payload, time = now) => JSON.stringify({ type, payload, timestamp: new Date(time).toISOString() });
  const meta = event("session_meta", { id });
  const doc = "## Computer Use\nPRIVATE browser instructions";
  const call = call_id => event("response_item", { type: "function_call", call_id, namespace: "mcp__cua_repl", name: "js", arguments: "PRIVATE" });
  const output = (call_id, time = now) => event("response_item", { type: "function_call_output", call_id,
    output: [{ type: "input_text", text: doc }, { type: "input_image", image_url: "data:image/png;base64," + "PRIVATE".repeat(50000) }] }, time);
  const turn = event("event_msg", { type: "task_started", turn_id: "turn1", turn_attribution: { turn_trigger: "composer" } });
  const compact = event("compacted", { message: "PRIVATE summary" });
  await writeFile(join(home, "sessions", `rollout-${id}.jsonl`), [meta, turn, call("old"), output("old", now - 10000), call("a"), output("a"), compact].join("\n"));
  const extra = join(home, "sessions", `rollout-${id}_${other}.jsonl.zst`);
  const second = [meta, turn, call("a"), output("a"), compact, call("b"), output("b"),
    event("event_msg", { type: "task_started", turn_id: "turn2", turn_attribution: { turn_trigger: "PRIVATE TRIGGER" } }),
    event("response_item", { type: "custom_tool_call", call_id: "c", name: "exec" }),
    event("response_item", { type: "custom_tool_call_output", call_id: "c", output: "PRIVATE".repeat(4000) })];
  await writeFile(extra, zstdCompressSync(Buffer.from(second.join("\n"))));
  const index = createSessionIndex(home); await index.refresh();
  const detail = await index.detail(`session:${id}`, now - 1000, now + 1000), e = detail.evidence;
  assert.equal(detail.agent_turns, 2); assert.equal(detail.user_turns, 1); assert.equal(detail.other_turns, 1);
  assert.equal(detail.tool_calls, 4); assert.equal(e.files, 2); assert.equal(e.output_count, 3);
  assert.equal(e.text_chars, doc.length * 2 + 28000); assert.equal(e.large_outputs, 1);
  assert.deepEqual(e.browser_docs, { blocks: 2, chars: doc.length * 2, repeated_blocks: 1, repeated_chars: doc.length });
  assert.equal(e.compactions.length, 1); assert.equal(e.largest_outputs[0].tool, "Tool orchestration");
  assert.doesNotMatch(JSON.stringify(detail), /PRIVATE|base64|call_id|arguments|image_url/);
  assert.equal((await index.detail(`session:${other}`)).available, false);
  const later = await index.detail(`session:${id}`, now + 1, now + 1000);
  assert.equal(later.evidence.browser_docs.repeated_blocks, 0); assert.equal(later.evidence.compactions.length, 0);
  await writeFile(extra, zstdCompressSync(Buffer.from([...second, event("compacted", {}, now + 10)].join("\n"))));
  assert.equal((await index.detail(`session:${id}`, 0, now + 1000)).evidence.compactions.length, 2);
});

test("review renders escaped session data, filtered evidence and unknown/zero prices without invalid numbers", () => {
  for (const rows of [[], [row()], [{ ...row(), actual_model: null }]]) {
    const data = { ...aggregate(rows, settings), settings };
    const html = renderSessionReview(data);
    assert.doesNotMatch(html, /<img|NaN|Infinity|undefined/);
    if (!rows.length) continue;
    const detail = { available: false, reason: "No local logs", model_filtered: true, diagnostics: diagnoseSession(rows, settings, { requests: true }) };
    assert.doesNotMatch(renderSessionDiagnosis(data.sessions[0], detail, data), /<img|NaN|Infinity|undefined/);
  }
});
