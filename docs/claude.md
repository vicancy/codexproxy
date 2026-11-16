# Claude through Copilot Messages

The native Copilot route accepts Codex Responses requests for Claude model IDs and translates them to Copilot's `/v1/messages`. Opus 5.5 (`claude-opus-5.5`) has been verified with text streaming, adaptive thinking and a two-turn tool call. Existing GPT requests continue to use the Responses endpoint.

## Select Opus in Codex

Export the current desktop client's catalog using its bundled Codex executable (an older separately installed CLI may not support `debug models`):

```sh
codex debug models > current-models.json
node scripts/create-claude-catalog.mjs current-models.json codexproxy-models.json
```

Set the global `model_catalog_json` in `~/.codex/config.toml` to the absolute path of `codexproxy-models.json`, before any TOML table headers. Keep the provider pointing to `http://127.0.0.1:17777/openai/v1` with `wire_api = "responses"`. Reload the client and select **Claude Opus 5.5**. The catalog preserves existing models and adds Opus with `low`, `medium`, `high`, `xhigh` and `max`; regenerate it from a fresh export after updating Codex. For CLI use, choose `-m claude-opus-5.5`.

Opus advertises a 1,000,000-token context window; this catalog sets auto-compaction at 850,000 tokens. The adapter defaults to 16,000 maximum output tokens unless `max_output_tokens` is supplied. Client history/compaction behavior still determines the usable context. The proxy requires full input history and does not implement `previous_response_id` storage or the Responses `/compact` endpoint.

## Supported behavior and limits

- Function, namespace and custom tools are translated to Claude tool definitions. Tool results and Claude thinking signatures survive subsequent turns. Named tool context without a call ID (including chat delegation) is preserved as user context. Streaming history items are committed after the upstream message ends so interrupted requests do not leave signed thinking or tool calls in retry history. Trailing thinking from older interrupted streams is omitted and logged when replaying history. Custom grammar tools are represented as a string input schema; Claude is not constrained by the original grammar.
- Codex can carry tool definitions in history as `additional_tools` input items instead of top-level `tools` (GPT threads do this). They are registered as Claude tools, so a thread can switch from GPT to Claude mid-conversation. Current top-level tools take precedence over the same tool in history, and a later `additional_tools` item replaces an earlier definition. Tools in the default `functions` namespace are treated as unnamespaced, matching how Codex and OpenAI name their calls.
- Text, image URLs/base64 images and inline base64 PDFs are supported. Unsupported content and tool types return explicit errors. OpenAI-hosted web search is omitted and recorded in adaptation logs; ordinary search functions and MCP tools remain usable.
- Reasoning effort maps to adaptive thinking plus `output_config.effort`. Unsupported efforts such as `ultra` are rejected. `none` disables thinking; forced tool choice requires this setting. Features on other Claude model versions depend on Copilot's capabilities and are not implied by the Opus validation.
- Encrypted reasoning cannot be replayed across Claude and GPT. Incompatible reasoning is omitted with a logged adaptation action when switching models; visible conversation and tool history are retained. Older Claude custom tool IDs are repaired when switching to GPT. Instructions are collected in Claude's system field.
- A supplied `prompt_cache_key` enables ephemeral cache breakpoints on existing system, tool and latest-message blocks. Claude matches prefixes rather than using that key as a cache identifier.
- Input usage includes Claude's ordinary input, cache reads and cache writes. Output already includes thinking. Separate reasoning token counts are not reported by this route and remain unknown in the dashboard. Missing usage stays unknown. Costs require a matching rate for the reported model (Copilot returns `claude-opus-5-5`); public pricing includes GitHub Copilot's published rate for it by default.
- Streaming failures remain failures; truncated streams cannot produce a successful completion. The proxy never retries paid inference on content/schema errors. Existing authentication retries remain limited to explicit 401/403 responses.

Protocol references: [Messages API](https://platform.claude.com/docs/en/api/messages/create), [streaming](https://platform.claude.com/docs/en/build-with-claude/streaming), and [Codex model catalogs](https://learn.chatgpt.com/docs/model-catalogs).
