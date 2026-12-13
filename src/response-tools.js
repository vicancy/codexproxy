import { createHash } from "node:crypto";

const toolName = (name, namespace) => `tool_${createHash("sha256").update(JSON.stringify([namespace ?? null, name])).digest("hex").slice(0, 32)}`;

// Both translated protocols expose Codex custom tools as a string argument.
// Stable names also let historical calls survive changes to the current catalog.
export function responseTools(payload, input, changes, reject) {
  const tools = [], toolMap = new Map();
  const visit = (tool, namespace, source = "tools") => {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) reject("Invalid tool definition");
    if (["web_search", "web_search_preview"].includes(tool.type)) {
      changes.push({ action: "omit_unsupported_tool", path: tool.type }); return;
    }
    if (tool.type === "namespace") {
      if (!Array.isArray(tool.tools) || typeof tool.name !== "string") reject("Invalid tool namespace");
      return tool.tools.forEach(t => visit(t, tool.name, source));
    }
    if (!["function", "custom"].includes(tool.type) || typeof tool.name !== "string") reject(`Unsupported tool type: ${tool.type}`);
    const ns = namespace === "functions" ? undefined : namespace;
    const name = toolName(tool.name, ns), existing = toolMap.get(name);
    const parameters = tool.type === "custom" ? { type: "object", properties: { input: { type: "string", description: "The complete raw tool input." } }, required: ["input"], additionalProperties: false }
      : tool.parameters ?? { type: "object", properties: {} };
    const definition = { name, description: tool.description ?? "", parameters };
    if (existing) {
      if (existing.source === "tools") {
        if (source === "tools") reject("Duplicate tool name");
        if (!changes.some(c => c.action === "omit_duplicate_tool")) changes.push({ action: "omit_duplicate_tool", path: "input.additional_tools" });
        return;
      }
      tools[existing.index] = definition;
      toolMap.set(name, { ...existing, name: tool.name, namespace: ns, type: tool.type });
      return;
    }
    toolMap.set(name, { name: tool.name, namespace: ns, type: tool.type, source, index: tools.length });
    tools.push(definition);
  };
  if (payload.tools != null && !Array.isArray(payload.tools)) reject("Tools must be an array");
  (payload.tools ?? []).forEach(t => visit(t));
  const additional = input.filter(item => item?.type === "additional_tools");
  for (const item of additional) {
    if (!Array.isArray(item.tools)) reject("Invalid additional_tools input item");
    item.tools.forEach(t => visit(t, undefined, "additional_tools"));
  }
  if (additional.length) changes.push({ action: "translate_additional_tools", path: "input.additional_tools" });
  const resolveTool = item => {
    const direct = toolName(item.name, item.namespace === "functions" ? undefined : item.namespace);
    if (toolMap.has(direct)) return direct;
    const matched = [...toolMap].filter(([, t]) => t.name === item.name || `${t.namespace}.${t.name}` === item.name);
    return matched.length === 1 ? matched[0][0] : direct;
  };
  return { tools, toolMap, resolveTool };
}
