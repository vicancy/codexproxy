import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export function followJournal(store, { unit = "codexproxy.service", spawnImpl = spawn } = {}) {
  const status = { state: "starting", last_event: null, imported: 0, error: null };
  let child, timer, stopped = false, useCursor = true;
  function connect() {
    const cursor = useCursor && store.get("cursor", null);
    child = spawnImpl("journalctl", ["-u", unit, "-o", "json", "--output-fields=MESSAGE,__CURSOR", "--no-pager", "--follow",
      ...(cursor ? ["--after-cursor", cursor] : ["--since", "30 days ago"])], { stdio: ["ignore", "pipe", "pipe"] });
    status.state = "following";
    child.stderr.on("data", () => { /* Never echo arbitrary journal content to the UI. Exit status is reported below. */ });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      let envelope, record;
      try { envelope = JSON.parse(line); } catch { return; }
      try { record = JSON.parse(envelope.MESSAGE); } catch { record = null; }
      try {
        const row = store.ingest(record, envelope.__CURSOR);
        status.last_event = new Date().toISOString(); status.error = null;
        if (row) status.imported++;
      } catch { status.state = "error"; status.error = "Unable to write to the dashboard database"; child.kill(); }
    });
    child.on("error", () => { status.error = "Unable to start journalctl. Run in WSL/Linux with journal read access."; });
    child.on("close", code => {
      lines.close();
      if (stopped) return;
      status.state = "error";
      status.error ??= `Log connection closed (${code ?? "spawn error"}); reconnecting in 10 seconds`;
      // A journal vacuum can invalidate a cursor. Re-read the bounded window; IDs deduplicate.
      useCursor = !cursor;
      timer = setTimeout(connect, 10000);
    });
  }
  connect();
  return { status, stop() { stopped = true; clearTimeout(timer); child?.kill(); } };
}
