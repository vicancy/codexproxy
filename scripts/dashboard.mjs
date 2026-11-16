import { homedir } from "node:os";
import { join } from "node:path";
import { openStore } from "../src/dashboard/store.js";
import { followJournal } from "../src/dashboard/journal.js";
import { createSessionIndex } from "../src/dashboard/sessions.js";
import { createDashboardServer } from "../src/dashboard/server.js";
import { createPublicPricing } from "../src/dashboard/pricing.js";

const port = Number(process.env.DASHBOARD_PORT ?? 17779);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid DASHBOARD_PORT");
const store = openStore(process.env.DASHBOARD_DB ?? join(homedir(), ".local", "share", "codexproxy", "dashboard.sqlite"));
const journal = followJournal(store, { unit: process.env.DASHBOARD_JOURNAL_UNIT ?? "codexproxy.service" });
const sessions = createSessionIndex(process.env.DASHBOARD_CODEX_HOME);
const pricing = createPublicPricing(store);
const updatePrices = () => pricing.refresh().catch(() => console.error("Dashboard public price cache update failed"));
void updatePrices();
const priceTimer = setInterval(updatePrices, 86400000).unref();
const server = createDashboardServer({ store, journal, sessions, pricing });
server.listen(port, "127.0.0.1", () => console.log(`Codexproxy Dashboard: http://127.0.0.1:${port}`));
server.on("error", error => { console.error(`Dashboard server error: ${error.code}`); pricing.stop(); clearInterval(priceTimer); journal.stop(); store.close(); process.exitCode = 1; });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => {
  pricing.stop(); clearInterval(priceTimer); journal.stop(); server.close(() => { store.close(); process.exit(0); });
});
