# Gemini through GitHub Copilot

Copilot direct mode accepts Codex Responses requests for `gemini-*` models and translates them to Copilot's `/chat/completions`. Use the same `http://127.0.0.1:17777/openai/v1` provider URL and `wire_api = "responses"` as GPT and Claude.

Follow the [dynamic model catalog setup](../README.md#从-copilot-获取模型列表), restart the proxy after updating it, then fully quit and reopen Codex. Gemini models appear when the account catalog enables them and advertises Chat Completions, streaming and tool calls. Names, context limits and reasoning levels come from Copilot; the adapter forwards the selected reasoning level unchanged.

Supported behavior:

- Text, streaming replies, system/developer instructions, and current-turn images supplied as HTTPS URLs or base64 data URLs.
- Function tools, namespaces, `additional_tools`, custom tools with raw string input, parallel tool calls and tool choice. Custom tools use a string argument upstream; grammar constraints are not enforced by Gemini.
- Tool results with images: text remains in the tool result and images follow all parallel results as user context.
- Copilot's opaque reasoning state is carried through Responses reasoning items for subsequent turns with the same model. It is omitted when switching models. Visible reasoning summaries are forwarded when supplied upstream.
- Input, output and cached token usage. Separate reasoning token usage is reported only when supplied upstream; otherwise it stays unknown. Missing usage is never replaced with zero.

Send full conversation history. `previous_response_id`, item references, file attachments and hosted tools other than the omitted OpenAI web search declarations are unsupported. External search functions remain available. Structured output formats (`json_object` and `json_schema`) return a local 400: Copilot can accept the format parameter without enforcing it. `store`, `service_tier`, `include`, `prompt_cache_key` and text verbosity do not have a mapping on this route. Provider caching can still occur and is reported in usage.

Streaming output is committed only after the upstream `[DONE]` marker and a finish reason. Interrupted streams cannot produce a successful completion. Token limits and content filtering produce incomplete responses. Upstream HTTP 413 is translated to `context_length_exceeded` for Codex recovery; other HTTP errors pass through. Generation is not retried on content or schema failures.

To verify a model available to your account, run `COPILOT_VERIFY_MODEL=<model-id> npm run copilot:verify` in WSL. This makes inference requests to check function and custom tool round trips, streamed replies and usage.
