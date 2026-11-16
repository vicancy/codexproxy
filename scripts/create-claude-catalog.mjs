import { readFile, writeFile } from "node:fs/promises";

// Export the current client's catalog with `codex debug models`, then append
// Claude without changing existing model definitions or their instructions.
const [basePath, outputPath] = process.argv.slice(2);
if (!basePath || !outputPath) throw new Error("Usage: node scripts/create-claude-catalog.mjs BASE.json OUTPUT.json");
const catalog = JSON.parse(await readFile(basePath, "utf8"));
if (!Array.isArray(catalog.models)) throw new Error("Expected a Codex ModelsResponse with a models array");
const template = catalog.models.find(m => m.slug === "gpt-6-astra");
if (!template) throw new Error("The base catalog must contain gpt-6-astra as a compatible schema template");
const opus = { ...template,
  slug: "claude-opus-5.5", display_name: "Claude Opus 5.5", description: "Claude through the local Copilot Messages adapter.",
  default_reasoning_level: "high", supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"].map(effort => ({ effort, description: `Claude ${effort} effort` })),
  visibility: "list", supported_in_api: true, priority: 1, upgrade: null, availability_nux: null,
  context_window: 1000000, max_context_window: 1000000, auto_compact_token_limit: 850000,
  additional_speed_tiers: [], service_tiers: [], default_service_tier: null,
  support_verbosity: false, default_verbosity: null, default_reasoning_summary: "detailed",
  supports_reasoning_summaries: true, supports_parallel_tool_calls: true,
  use_responses_lite: false, supports_search_tool: false, experimental_supported_tools: [],
  input_modalities: ["text", "image"], supports_image_detail_original: false,
  base_instructions: "You are Codex, a coding assistant powered by Claude. Help the user complete their task using the available tools. Inspect relevant code before editing, preserve existing work, and verify changes with appropriate tests. Follow the supplied system, developer, repository and user instructions. Keep the user informed of meaningful progress. Never claim an action or test succeeded without evidence.",
};
delete opus.model_messages;
delete opus.comp_hash;
delete opus.web_search_tool_type;
catalog.models = [...catalog.models.filter(m => m.slug !== opus.slug), opus];
await writeFile(outputPath, JSON.stringify(catalog, null, 2) + "\n", { mode: 0o600 });
console.log(`Wrote ${catalog.models.length} model definitions, including ${opus.display_name}, to ${outputPath}`);
