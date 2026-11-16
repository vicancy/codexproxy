# Local usage dashboard

The dashboard is a separate, loopback-only Node process. It reads `codexproxy.service`'s structured journal events, stores allowlisted completed-request metadata in SQLite, and serves a browser UI. It does not call the upstream model or change direct/bridge forwarding.

Use Node.js 24 (Node 22.13+ supports the database; compressed Codex rollouts require a Node release with Zstandard support). No extra npm dependency or frontend build is needed.

## Run in WSL

```bash
cd /home/vicancy/codexproxy
# Optional: Windows Codex metadata, for session titles and user/agent turn counts.
export DASHBOARD_CODEX_HOME=/mnt/c/Users/YOUR_USER/.codex
npm run dashboard
```

Open **http://localhost:17779** in a Windows browser. WSL localhost forwarding must be enabled. The service binds to `127.0.0.1`; it is not a remote/team dashboard. Host, Origin and JSON mutation checks reject cross-site access. UI assets do not contact external servers.

To keep it running with systemd:

```bash
sudo bash scripts/install-dashboard-service.sh
sudoedit /etc/default/codexproxy-dashboard
# DASHBOARD_CODEX_HOME=/mnt/c/Users/YOUR_USER/.codex
sudo systemctl restart codexproxy-dashboard.service
```

The installer uses the repository owner and their latest nvm Node, or `DASHBOARD_NODE_BIN`. It enables the dashboard only; it does not restart the proxy or the Copilot bridge. Re-running the installer preserves `/etc/default/codexproxy-dashboard`; restart the dashboard explicitly after updating its code/unit.

Options:

| Environment variable | Default / meaning |
| --- | --- |
| `DASHBOARD_PORT` | `17779` |
| `DASHBOARD_DB` | `~/.local/share/codexproxy/dashboard.sqlite` |
| `DASHBOARD_JOURNAL_UNIT` | `codexproxy.service` |
| `DASHBOARD_CODEX_HOME` | Optional local Codex directory; WSL can read a Windows mount |
| `DASHBOARD_WINDOWS_NODE` | For a Windows Codex directory mounted in WSL: `/mnt/c/Program Files/nodejs/node.exe`; requires Windows Node 22.13+ and WSL interop |

The systemd service gets journal read access through `SupplementaryGroups=systemd-journal`. Data directories are private and the service uses umask `0077`. Settings and session annotations are stored in the same SQLite database. No prompt, response content, tool arguments, or authentication headers are stored. Session titles appear in local API responses but are not written to the database. Rollouts are only read when opening session details; only counters/timestamps are retained in memory.

For a Codex directory on `/mnt/<drive>/`, the dashboard runs the allowlisted read-only metadata query through Windows Node. This avoids SQLite WAL locking errors across Windows and WSL. The process receives a database path and returns only session IDs, titles and archive state; it uses no shell, network listener or database copy. A metadata read error is shown in the UI and retains the last known state with archive-directory fallback.

## Metrics and interpretation

- **Caller app vs upstream:** `client_app` identifies the incoming client (`codex`, `github-copilot`, or `unknown`); `provider` identifies the configured upstream (`azure` or `github-copilot`). Both can be filtered independently. The overview groups call paths by app and upstream; models and prices remain grouped by upstream and returned model. A GitHub Copilot upstream does not imply a GitHub Copilot caller.
- **App identification:** the proxy first reads the optional `x-codexproxy-client-app: codex` or `x-codexproxy-client-app: github-copilot` header, then recognizes incoming Codex `originator`/User-Agent or Copilot User-Agent/plugin markers. Configure this header in the calling app's custom request headers if it does not send recognizable markers. The marker is removed before forwarding; only the app category and identification method are logged, never raw headers. Generic VS Code headers and session IDs alone do not identify an app. The dashboard can also identify Codex through an exact match with local session metadata; explicit app labels take precedence. Otherwise the app stays unknown.
- **Legacy upstream:** the old proxy defaulted to Azure. Journal events without a provider and previously stored unknown-provider rows are interpreted as Azure, with a `legacy_default` attribution shown in request details and route counts. This compatibility rule is applied on read without rewriting stored history. New logs explicitly record the configured provider, independently of the caller app.
- **Requested vs returned model:** returned model names are upstream declarations, not proof of internal hardware/deployment routing. Missing returned models stay unconfirmed and are not priced from a requested alias.
- **Tokens:** total input includes cached input, output includes reasoning output. Non-cached input is `input - cached`, derived only when both counters are known; it includes cache writes if reported separately. The input split and stacked chart use the same paired samples for cached/non-cached values, and show known input with missing cache details separately. This also works for previously stored records. Subsets are not added again. Unknown values stay `null`; sums show observed totals and request coverage. Total tokens are only shown when reported, not inferred.
- **Reference cost:** public Standard USD rates are enabled by default for exact returned model names: OpenAI `gpt-6-astra`, `gpt-6.1-sol` and `gpt-6-luna`, plus Claude `claude-opus-5-5` from GitHub Copilot's published usage-based rates (provider list price). This common API price index also covers Copilot, Azure and historical Azure records. Provider + returned-model manual overrides take precedence. Unlisted or unconfirmed models stay unpriced. Disable public pricing to use manual-only rates or another currency; there is no FX conversion.
- **Cost formula:** `((input - cached - cache_write) * input_rate + cached * cached_rate + cache_write * write_rate) * input_multiplier + output * output_rate * output_multiplier`, divided by one million. Public rates include cache-write prices. OpenAI rates apply the documented full-request multiplier above 272K input tokens (2x input/cache, 1.5x output). Claude Opus 5.5 has one published GitHub Copilot tier across its 1M context window, so no long-context multiplier applies; if GitHub publishes a separate long-context tier, refresh fails and keeps the last good rate. Service tiers such as Fast/Batch are deliberately normalized to Standard for trend comparison. Unknown cache details only allow costing when cached/input rates match. Manual overrides use fixed rates without long-context tiers. Their optional cache-write rate prices reported cache writes; without it, nonzero cache writes stay unpriced. Zero rates must be entered explicitly.
- **Price updates and trends:** the backend fetches the three fixed OpenAI model pages and the GitHub Copilot models-and-pricing page at startup if due, then every 24 hours. The GitHub row is accepted only with the expected table columns and a single Default tier. The settings page shows source URLs, per-model update times and a refresh button (at most once per minute). Only public pages are requested; no local metadata is transmitted. A bundled snapshot (OpenAI verified 2026-10-19, GitHub Copilot verified 2026-10-28) works immediately offline; successful refreshes persist in SQLite. Failed or unrecognized pages retain the last good rate and show a notice. Current rates recalculate all history, so the hourly/daily cost chart compares consumption at one price basis rather than reconstructing invoices or historical price changes. Partial totals retain request coverage.
- **Billing:** token cost is a consumption estimate, not an invoice. Copilot plan credits, legacy premium requests, included allowances, subscription fees, discounts, taxes and Azure provisioned capacity are not inferred from proxy request counts. Consult [GitHub billing](https://docs.github.com/en/copilot/reference/copilot-billing) or the actual provider bill.
- **Latency:** request duration P50/P95 uses nearest rank. `first_text_ms` is the time from proxy request receipt to the first nonempty streaming output-text delta (Responses or Chat); it excludes early SSE metadata and tool-argument deltas. It is an observed first-visible-text latency, not an internal model TTFT. Old/nonstreaming requests remain unknown. `first_byte_ms` is separate. End-to-end output tok/s includes queueing, waiting and reasoning; it is not pure decoding speed.
- **Reliability:** errors include `*_error` and `stream_interrupted`; cancellations, incomplete outputs and HTTP/upstream token rate limits are counted separately. A client request ID can span many model calls, so reusing it does not identify a retry. A request ending successfully does not prove a task was solved.
- **Session cost review:** the default page ranks sessions by known estimated cost and shows call counts, average input size, cost components and non-successful calls with pricing coverage. Open a session for its five most expensive matching calls and local evidence: user turns, tool calls, large text outputs, repeated browser reference blocks and compaction timestamps. Local evidence merges matching rollout files, includes the selected time range and is independent of app/provider/model filters. Text sizes are character counts, excluding images; they do not measure billed tokens, useful work or proven waste. Raw tool content is not stored or returned.
- **Sessions:** explicit session header wins. Otherwise a stored SHA-256 cache key can exactly match the SHA-256 of a local Codex session UUID. Remaining cache keys are grouped with an unrecognized-session label. No key means unattributed, not a fabricated session. Titles come from `session_index.jsonl` and the local Codex state database. Read-only database access selects only thread ID, title, archive flag and archive timestamp. The newest `state_N.sqlite` in the configured Codex directory takes priority; `sqlite/` is a legacy fallback. UUID paths in `sessions/` and `archived_sessions/` locate rollouts, including `.jsonl.zst`. Archive flags are authoritative even without a file move; an archive directory provides a fallback. Metadata refreshes about once per minute. Only sessions with collected proxy requests appear in usage statistics.
- **Rounds:** unique `task_started.turn_id` events count agent turns; only observed `composer`/`edit_user_message` triggers count confirmed user turns. Unknown/other triggers are separate. Unique `function_call` and `custom_tool_call` call IDs count tools. These counters cover the entire session in the selected time range, independent of app/provider/model filters. Unknown rollout schemas or unavailable files are not treated as zero.
- **Task efficiency:** archived sessions automatically count as completed, following the user's workflow. Explicit manual results override the archive default; select “自动（按归档状态）” to restore it. Unarchiving withdraws automatic completion without changing manual results. Category-only edits preserve automatic status. Completed-session call/cost metrics use only current filtered records, and average cost includes only fully priced sessions in the window. A long session may contain multiple tasks or partially observed history; compare similar task types and prefer “all collected” with complete coverage. Completion describes workflow state, not a model quality score.

These model/token/latency dimensions follow common [OpenTelemetry GenAI observability practices](https://opentelemetry.io/blog/2026/genai-observability/); this implementation reads existing structured logs rather than exporting OTLP.

## Collection and operation

At first start, read up to the last 30 days of available journal history, then follow live events. Save the journal cursor with each ingestion transaction. On restart, resume after that cursor. If vacuuming invalidates it, replay the 30-day window; request UUIDs deduplicate records. Only completed POST Responses / Chat Completions enter totals; in-flight requests do not. History already saved in SQLite remains available even after journal rotation. There is no automatic database pruning; stop the dashboard before backing up its database together with any WAL files, or use SQLite's backup facility.

Filters support 1h / 24h / 7d / 30d / all collected, Provider and returned model. At most 100,000 newest matching-time records are loaded, with a visible truncation notice. Requests page in groups of 50; session details show the newest 50 matching requests. The browser refreshes every 10 seconds while visible, preserving open dialogs and unsaved settings. You can export the current request page as JSON.

## Consumption insights

Open **Usage insights** in the sidebar (or `http://localhost:17779/#insights`). The overview also shows input-cost share, the reference cache price difference, and spending concentration. All charts follow the global filters:

- **Cost composition / cache comparison:** split ordinary input, cached input, cache writes, unknown input detail and output cost. The no-cache counterfactual changes only cached-read pricing to the ordinary input rate, retaining the same tokens, outputs and long-context tier. It is a reference price difference, not actual cash savings.
- **Conversation growth:** select one of the 12 sessions with the most observed calls, then switch between input context and average request cost. Up to 40 consecutive-call bins include the full observed sequence, not just the request table's first page. The first/last-five ratio requires at least 10 calls and complete counters at both edges. Missing values create gaps; the first observed call is not necessarily the conversation start.
- **Session spending:** rank the top five by known cost, show cumulative share of attributable cost and per-priced-call averages, and keep unattributed spend separate. Click a session to inspect it. Sidebar titles take precedence over older database titles so renamed chats remain recognizable.
- **Cost/output density:** an 18×14 logarithmic grid includes all valid request pairs without sampling. Shade indicates request count; hover shows exact cost/output ranges and median duration. Output includes reasoning and is not a quality score. The eight most expensive requests below it open their metadata.
- **Latency / reliability:** count durations in fixed bands, and show mutually exclusive time-bucket outcomes (limit, disconnect/cancel, success, other error, other). Non-success cost retains pricing coverage; missing usage does not imply a free failure.
- **Model comparison:** a bubble chart uses paired request-cost and duration samples for both medians, with bubble size indicating sample count. Groups below 20 samples are flagged; workload differences prevent treating this as a model-quality ranking. Click a legend entry to filter.

```bash
systemctl status codexproxy-dashboard.service
journalctl -u codexproxy-dashboard.service -n 30 --no-pager
curl http://127.0.0.1:17779/api/data
```

Telemetry added to `src/telemetry.js` takes effect when the **proxy** next restarts. Restart only when active streams have finished; the dashboard can already read old logs without restarting the proxy. Keep Windows and WSL source edits consistent by opening the WSL checkout through `\\wsl.localhost\Ubuntu\home\vicancy\codexproxy`; run Git/npm in WSL. A separate `C:\repos\codexproxy` checkout only shares changes you explicitly synchronize.

### Compare task completion

Open **Task comparison** to compare model calls and tokens per completed session by reported model, client app (the available harness identifier), upstream and task type. Time and route filters select sessions with matching activity; the comparison then uses all collected calls in each session, rather than just the filtered requests. Mixed or unconfirmed configurations are listed separately.

Group cells show medians, means, ranges and sample coverage. Token and cost metrics require complete reporting for that metric within each session. Calls include errors and cancellations. Task types and completion outcomes can be edited in session details; archive status remains the default completion signal. These are observational comparisons: harness versions/configuration, task difficulty, missing pre-logging history and work outside this proxy are not measured.

## Thinking levels

Open **Thinking levels** (`http://localhost:17779/#effort`) to compare forwarded reasoning effort within each reported model, client app and provider. The page follows the global time and route filters and shows calls, token means/medians, input/cache breakdown, estimated cost per call, duration P50/P95, first-text latency and expandable token totals. Every metric includes reporting coverage; missing levels remain Unknown and missing counters are excluded from averages.

Grouping uses the final `reasoning_effort` sent by the proxy, after rules such as Sticky High. Request details also show `requested_reasoning_effort` for newly ingested records; older stored rows may lack it. This records the forwarded setting, not confirmation of the upstream's internal behavior. Request-level comparisons are observational: input length, caching, task difficulty and failures can differ across levels, so lower token usage does not establish better task efficiency.
