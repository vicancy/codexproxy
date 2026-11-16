import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { readSessionMetadata } from "./session-metadata.js";

const hash = value => createHash("sha256").update(value).digest("hex");
const uuidPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const userTriggers = new Set(["composer", "edit_user_message"]);
const toolClass = name => /cua_repl/.test(name ?? "") ? "Browser automation"
  : /exec_command|write_stdin|apply_patch|view_image/.test(name ?? "") ? "Shell / file tools"
  : /^(?:functions[._])?exec$/.test(name ?? "") ? "Tool orchestration" : name ? "Other tools" : "Unknown tool";
function outputEvidence(output) {
  // Count text blocks only: image URLs/base64 are not text context estimates.
  const texts = typeof output === "string" ? [output] : Array.isArray(output)
    ? output.filter(b => ["text", "input_text"].includes(b.type) && typeof b.text === "string").map(b => b.text) : [];
  const docs = texts.filter(t => /^(?:## Computer Use|# Other Browser APIs|# Selected Browser)\r?\n/.test(t.trimStart()));
  return { chars: texts.reduce((n, t) => n + t.length, 0), measured: typeof output === "string" || Array.isArray(output),
    docs: docs.map(t => ({ hash: hash(t.trim()), chars: t.length })) };
}

// Titles are optional local metadata. Prompt text and tool arguments are never returned or stored.
export function createSessionIndex(home, { refreshMs = 60000 } = {}) {
  let refreshed = 0, names = new Map(), hashes = new Map(), paths = new Map(), archivedPaths = new Set(), metadata = new Map(), metadataError = null, pending;
  const cache = new Map();
  async function refresh() {
    if (pending) return pending;
    if (Date.now() - refreshed < refreshMs) return;
    pending = (async () => {
      if (!home) return;
      try {
        const content = await readFile(join(home, "session_index.jsonl"), "utf8");
        const next = new Map();
        for (const line of content.split(/\r?\n/)) {
          try {
            const item = JSON.parse(line);
            if (uuidPattern.test(item.id) && typeof item.thread_name === "string") next.set(item.id.toLowerCase(), item.thread_name.slice(0, 240));
          } catch { /* Partial append or unknown schema. */ }
        }
        names = next;
      } catch { /* Optional. Raw session IDs still work. */ }
      // The app can archive without moving the rollout. Prefer its explicit database flag.
      // Read only the small metadata allowlist; never read prompts, credentials or app settings.
      try {
        let database;
        for (const directory of [home, join(home, "sqlite")]) {
          const candidates = (await readdir(directory).catch(() => [])).filter(p => /^state_\d+\.sqlite$/.test(p))
            .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
          if (candidates.length) { database = join(directory, candidates[0]); break; }
        }
        const next = new Map();
        if (database) {
          for (const r of await readSessionMetadata(database)) {
            if (!uuidPattern.test(r.id)) continue;
            const id = r.id.toLowerCase();
            next.set(id, { archived: r.archived === 1 ? true : r.archived === 0 ? false : null,
              archived_at: Number.isFinite(r.archived_at) && r.archived_at > 0 ? r.archived_at * 1000 : null,
              title: typeof r.title === "string" ? r.title.slice(0, 240) : null });
          }
        }
        metadata = next; metadataError = null;
      } catch { metadataError = "Codex archive status is temporarily unavailable. Keeping previous state and using archive directories as a fallback."; }
      // The sidebar index contains renamed titles; the database title may still be the initial message.
      for (const [id, item] of metadata) if (item.title && !names.has(id)) names.set(id, item.title);
      hashes = new Map([...new Set([...names.keys(), ...metadata.keys()])].map(id => [hash(id), id]));
      const nextPaths = new Map(), nextArchived = new Set();
      for (const directory of ["sessions", "archived_sessions"]) {
        try {
          for (const path of await readdir(join(home, directory), { recursive: true })) {
            const match = /([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})(?:_[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})?\.jsonl(\.zst)?$/i.exec(path);
            if (match) {
              const id = match[1].toLowerCase();
              if (!nextPaths.has(id)) nextPaths.set(id, []);
              nextPaths.get(id).push(join(home, directory, path)); hashes.set(hash(id), id);
              if (directory === "archived_sessions") nextArchived.add(id);
            }
          }
        } catch { /* Optional metadata directory. */ }
      }
      paths = nextPaths; archivedPaths = nextArchived;
    })().finally(() => { refreshed = Date.now(); pending = null; });
    return pending;
  }
  function enrich(row) {
    const matched = row.cache_key && hashes.get(row.cache_key);
    const id = row.session_id ?? matched;
    const knownCodex = id && (names.has(id) || metadata.has(id) || paths.has(id));
    return { ...row, session_key: id ? `session:${id}` : row.cache_key ? `cache:${row.cache_key}` : null,
      ...((!row.client_app || row.client_app === "unknown") && knownCodex
        ? { client_app: "codex", client_app_source: "session_metadata" } : {}),
      session_archived: id ? metadata.get(id)?.archived ?? (archivedPaths.has(id) ? true : null) : null,
      session_archived_at: id ? metadata.get(id)?.archived_at ?? null : null,
      session_title: id ? names.get(id) ?? id : row.cache_key ? `Unidentified session · ${row.cache_key.slice(0, 10)}` : null,
      session_source: row.session_id ? "session_header" : matched ? "cache_key_matches_session_id" : row.cache_key ? "cache_key_only" : null };
  }
  async function detail(key, since = 0, until = Date.now()) {
    const id = key.startsWith("session:") ? key.slice(8) : null;
    const files = paths.get(id)?.toSorted();
    if (!files?.length) return { available: false, reason: "No matching local session file; turn counts unavailable" };
    try {
      const signatures = await Promise.all(files.map(async path => { const info = await stat(path); return `${path}:${info.size}:${info.mtimeMs}`; }));
      const signature = signatures.join("|");
      let entries = cache.get(id);
      if (entries?.signature !== signature) {
        const turns = new Map(), tools = new Map(), outputs = new Map(), compactions = new Map();
        let ignoredFiles = 0;
        for (const path of files) {
        const input = createReadStream(path);
        const decoder = path.endsWith(".zst") ? zlib.createZstdDecompress?.() : null;
        if (path.endsWith(".zst") && !decoder) { input.destroy(); return { available: false, reason: "This Node version cannot read compressed session files. Use Node 24." }; }
        const stream = decoder ? input.pipe(decoder) : input;
        input.on("error", error => stream.destroy(error));
        const fileTurns = new Map(), fileTools = new Map(), fileOutputs = new Map(), fileCompactions = new Map();
        let matches = true;
        try {
          for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
            try {
              const r = JSON.parse(line), p = r.payload;
              if (!p) continue;
              if (r.type === "session_meta" && p.id && p.id.toLowerCase() !== id) { matches = false; break; }
              const time = Date.parse(r.timestamp);
              if (!Number.isFinite(time)) continue;
              if (r.type === "event_msg" && p.type === "task_started" && typeof p.turn_id === "string") {
                const trigger = p.turn_attribution?.turn_trigger;
                fileTurns.set(p.turn_id, { time, trigger: userTriggers.has(trigger) ? trigger : !trigger ? "unknown" : "other" });
              }
              if (r.type === "response_item" && ["function_call", "custom_tool_call"].includes(p.type) && typeof (p.call_id ?? p.id) === "string") {
                fileTools.set(p.call_id ?? p.id, { time, tool: toolClass(p.namespace ? `${p.namespace}.${p.name}` : p.name) });
              }
              if (r.type === "response_item" && ["function_call_output", "custom_tool_call_output"].includes(p.type) && typeof p.call_id === "string")
                fileOutputs.set(p.call_id, { time, ...outputEvidence(p.output) });
              if (r.type === "compacted") fileCompactions.set(time, { time });
            } catch { /* Ignore partial lines and unrelated payloads. */ }
          }
        } finally { input.destroy(); decoder?.destroy(); }
        if (matches) {
          for (const [k, v] of fileTurns) turns.set(k, v);
          for (const [k, v] of fileTools) tools.set(k, v);
          for (const [k, v] of fileOutputs) outputs.set(k, v);
          for (const [k, v] of fileCompactions) compactions.set(k, v);
        } else ignoredFiles++;
        }
        entries = { signature, ignoredFiles, turns: [...turns.values()], tools: [...tools.values()],
          outputs: [...outputs].map(([call, output]) => ({ ...output, tool: tools.get(call)?.tool ?? "Unknown tool" })), compactions: [...compactions.values()] };
        if (cache.size >= 100) cache.delete(cache.keys().next().value);
        cache.set(id, entries);
      }
      const inRange = t => t.time >= since && t.time <= until;
      const turns = entries.turns.filter(inRange), outputs = entries.outputs.filter(inRange).sort((a, b) => a.time - b.time);
      const docs = new Set(); let docBlocks = 0, docChars = 0, repeatedBlocks = 0, repeatedChars = 0;
      for (const output of outputs.filter(o => o.tool === "Browser automation")) for (const d of output.docs) {
        docBlocks++; docChars += d.chars;
        if (docs.has(d.hash)) { repeatedBlocks++; repeatedChars += d.chars; }
        docs.add(d.hash);
      }
      const evidence = { files: files.length - entries.ignoredFiles, ignored_files: entries.ignoredFiles,
        outputs_available: entries.outputs.length > 0, output_count: outputs.length,
        measured_outputs: outputs.filter(o => o.measured).length,
        text_chars: outputs.reduce((n, o) => n + o.chars, 0), large_output_threshold: 20000,
        large_outputs: outputs.filter(o => o.chars > 20000).length,
        browser_docs: { blocks: docBlocks, chars: docChars, repeated_blocks: repeatedBlocks, repeated_chars: repeatedChars },
        compactions: entries.compactions.filter(inRange).sort((a, b) => a.time - b.time),
        largest_outputs: outputs.filter(o => o.measured).toSorted((a, b) => b.chars - a.chars).slice(0, 5)
          .map(o => ({ time: o.time, tool: o.tool, chars: o.chars })) };
      return { available: entries.turns.length > 0,
        ...(!entries.turns.length ? { reason: "No supported turn events in the session file; turn counts unavailable" } : {}),
        evidence, agent_turns: turns.length,
        user_turns: turns.filter(t => userTriggers.has(t.trigger)).length,
        unknown_trigger_turns: turns.filter(t => t.trigger === "unknown").length,
        other_turns: turns.filter(t => t.trigger !== "unknown" && !userTriggers.has(t.trigger)).length,
        tool_calls: entries.tools.filter(inRange).length,
        turns };
    } catch { return { available: false, reason: "Local session file is unavailable or uses an unsupported format" }; }
  }
  return { refresh, enrich, detail, status: () => ({ configured: Boolean(home), titles: names.size, rollouts: paths.size,
    archived: [...new Set([...metadata.keys(), ...archivedPaths])].filter(id => metadata.get(id)?.archived ?? archivedPaths.has(id)).length,
    error: metadataError }) };
}
