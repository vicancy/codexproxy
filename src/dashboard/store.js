import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { attribution, normalizeRecord } from "./metrics.js";

export function openStore(path) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, time INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS requests_time ON requests(time);
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS annotations (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const insert = db.prepare("INSERT OR IGNORE INTO requests VALUES (?,?,?)");
  const set = db.prepare("INSERT OR REPLACE INTO state VALUES (?,?)");
  return {
    ingest(record, cursor) {
      const row = normalizeRecord(record);
      db.exec("BEGIN");
      try {
        if (row) insert.run(row.id, row.time, JSON.stringify(row));
        if (cursor) set.run("cursor", JSON.stringify(cursor));
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      return row;
    },
    rows(since = 0) { return db.prepare("SELECT record FROM requests WHERE time >= ? ORDER BY time DESC LIMIT 100001").all(since)
      .map(x => { const row = JSON.parse(x.record); return { ...row, ...attribution(row) }; }); },
    get(key, fallback) { const row = db.prepare("SELECT value FROM state WHERE key=?").get(key); return row ? JSON.parse(row.value) : fallback; },
    set(key, value) { set.run(key, JSON.stringify(value)); },
    annotations() { return Object.fromEntries(db.prepare("SELECT key,value FROM annotations").all().map(r => [r.key, JSON.parse(r.value)])); },
    annotate(key, value) { db.prepare("INSERT OR REPLACE INTO annotations VALUES (?,?)").run(key, JSON.stringify(value)); },
    count() { return db.prepare("SELECT count(*) AS n FROM requests").get().n; },
    close() { db.close(); }
  };
}
