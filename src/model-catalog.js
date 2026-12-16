import { isClaudeModel } from "./claude.js";
import { isGeminiModel } from "./gemini.js";

const reasoningLevels = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const codingInstructions = "You are Codex, a coding assistant. Help the user complete their task using the available tools. Inspect relevant code before editing, preserve existing work, and verify changes with appropriate tests. Follow the supplied system, developer, repository and user instructions. Keep the user informed of meaningful progress. Never claim an action or test succeeded without evidence.";

export function validateCodexCatalog(catalog) {
  const slugs = catalog?.models?.map?.(model => model?.slug);
  if (!Array.isArray(slugs) || !slugs.length || slugs.some(slug => typeof slug !== "string" || !slug.trim()) ||
      new Set(slugs).size !== slugs.length) throw new Error("Invalid Codex model catalog");
}

// The local catalog supplies the current Codex client's schema and instructions,
// never membership. Only models advertised by this Copilot account are returned.
export function buildCopilotModelCatalog(base, upstream, { native = true } = {}) {
  validateCodexCatalog(base);
  if (!Array.isArray(upstream?.data)) throw new Error("Invalid Copilot model catalog");
  const template = base.models.find(model => model.supported_in_api && model.visibility === "list") ?? base.models[0];
  const definitions = new Map(base.models.map(model => [model.slug, model]));
  const seen = new Set();
  const models = [];
  for (const model of upstream.data) {
    const capabilities = model?.capabilities ?? {}, supports = capabilities.supports ?? {};
    const endpoints = model?.supported_endpoints ?? [];
    const claude = isClaudeModel(model?.id);
    const gemini = isGeminiModel(model?.id);
    const compatible = native && claude
      ? endpoints.includes("/v1/messages") && supports.adaptive_thinking === true
      : native && gemini ? endpoints.includes("/chat/completions")
      : endpoints.includes("/responses");
    if (typeof model?.id !== "string" || !model.id.trim() || seen.has(model.id) ||
        model.model_picker_enabled !== true || capabilities.type !== "chat" ||
        model.policy?.state && model.policy.state !== "enabled" ||
        supports.streaming !== true || supports.tool_calls !== true || !compatible) continue;
    seen.add(model.id);
    const existing = definitions.get(model.id);
    const limits = capabilities.limits ?? {};
    const efforts = (supports.reasoning_effort ?? []).filter(effort => reasoningLevels.has(effort));
    const context = limits.max_context_window_tokens;
    const entry = {
      ...(existing ?? template),
      slug: model.id, display_name: model.name || model.id,
      description: `${model.name || model.id} via GitHub Copilot.`,
      visibility: "list", supported_in_api: true, priority: models.length,
      upgrade: null, availability_nux: null,
      supported_reasoning_levels: efforts.map(effort => ({ effort, description: `${effort} reasoning effort` })),
      default_reasoning_level: efforts.includes(existing?.default_reasoning_level) ? existing.default_reasoning_level
        : efforts.includes("high") ? "high" : efforts[0] ?? "none",
      supports_reasoning_effort_updates: efforts.length > 0,
      context_window: context ?? null, max_context_window: context ?? null,
      auto_compact_token_limit: context ? Math.floor(Math.min(context, limits.max_prompt_tokens ?? context) * 0.85) : null,
      supports_parallel_tool_calls: supports.parallel_tool_calls === true,
      input_modalities: supports.vision === true ? ["text", "image"] : ["text"],
      supports_image_detail_original: false,
      additional_speed_tiers: [], service_tiers: [], default_service_tier: null,
      use_responses_lite: false, experimental_supported_tools: [],
      supports_search_tool: model.id === "gpt-6.3-astra",
      support_verbosity: false, default_verbosity: null,
      ...(native && (claude || gemini) ? { default_reasoning_summary: "detailed", supports_reasoning_summaries: true } : {})
    };
    // Unknown models must not inherit another model's identity or prompt template.
    if (!existing) {
      entry.base_instructions = codingInstructions;
      entry.default_reasoning_summary = native && (claude || gemini) ? "detailed" : "none";
      delete entry.model_messages;
    }
    delete entry.comp_hash;
    delete entry.web_search_tool_type;
    models.push(entry);
  }
  if (!models.length) throw new Error("Copilot returned no compatible models");
  return { ...base, models };
}
