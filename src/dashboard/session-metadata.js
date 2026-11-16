import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
// Keep this function self-contained so Windows Node can run the same allowlisted query.
function readNative(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=100");
    const columns = db.prepare("PRAGMA table_info(threads)").all().map(c => c.name);
    if (!["id", "title", "archived"].every(c => columns.includes(c))) throw new Error("Unsupported session metadata schema");
    const archiveTime = columns.includes("archived_at") ? "archived_at" : "NULL AS archived_at";
    return db.prepare(`SELECT id, substr(title, 1, 240) AS title, archived, ${archiveTime} FROM threads`).all();
  } finally { db.close(); }
}
const script = `import { DatabaseSync } from "node:sqlite"; const read = ${readNative.toString()}; process.stdout.write(JSON.stringify(read(process.argv[1])));`;

export async function readSessionMetadata(path, { platform = process.platform, run = execute,
  windowsNode = process.env.DASHBOARD_WINDOWS_NODE ?? "/mnt/c/Program Files/nodejs/node.exe" } = {}) {
  const mount = /^\/mnt\/([a-z])\/(.+)$/i.exec(path);
  if (platform !== "linux" || !mount) return readNative(path);
  // DrvFS cannot reliably share SQLite WAL locks with the running Windows app.
  // Use Windows SQLite via an ordinary local process, without a shell or another server.
  const nativePath = `${mount[1].toUpperCase()}:/${mount[2]}`;
  const { stdout } = await run(windowsNode, ["--input-type=module", "--eval", script, nativePath], {
    timeout: 10000, maxBuffer: 8 * 1024 * 1024, windowsHide: true
  });
  const rows = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("Invalid session metadata");
  return rows;
}
