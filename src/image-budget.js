// Responses content parts only: never traverse tool schemas, metadata or encrypted state.
export const DEFAULT_MAX_REQUEST_IMAGES = 40;
export const OMITTED_IMAGE_TEXT = "[Older image omitted by local proxy image budget; original text and tool result retained.]";

// Mutates only the parsed request, after counting. Input order is chronological in Codex.
// Tool call/result items, IDs, text and encrypted content are left in place.
export function applyImageBudget(request, maxImages = DEFAULT_MAX_REQUEST_IMAGES) {
  if (maxImages === 0 || !Array.isArray(request?.input)) {
    return { before: 0, removed: 0, after: 0 };
  }

  const images = [];
  for (const item of request.input) {
    for (const parts of [item?.content, item?.output]) {
      if (!Array.isArray(parts)) continue;
      for (let index = 0; index < parts.length; index++) {
        if (parts[index]?.type === "input_image") images.push({ parts, index });
      }
    }
  }

  const removed = Math.max(0, images.length - maxImages);
  for (const { parts, index } of images.slice(0, removed)) {
    parts[index] = { type: "input_text", text: OMITTED_IMAGE_TEXT };
  }
  return { before: images.length, removed, after: images.length - removed };
}
