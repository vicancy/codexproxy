import { StringDecoder } from "node:string_decoder";

// Frame only the top-level input array. JSON.parse validates each complete
// element and the remaining request (with [] in place of that array).
export function createInputReader(onItem) {
  const decoder = new StringDecoder("utf8");
  let envelope = "", fragment = "", input, inInput = false;
  let depth = 0, quoted = false, escaped = false;

  function write(chunk) {
    const text = decoder.write(chunk);
    if (!text) return;
    let start = 0;
    const take = end => {
      const value = fragment + text.slice(start, end);
      fragment = "";
      start = end;
      return value;
    };

    // Skip long runs of base64. An escape can straddle two HTTP chunks.
    const markers = /["\\[\]{},]/g;
    markers.lastIndex = escaped ? 1 : 0;
    escaped = false;
    while (markers.test(text)) {
      const i = markers.lastIndex - 1;
      const c = text[i];
      if (quoted && c === "\\") {
        escaped = markers.lastIndex === text.length;
        markers.lastIndex++;
        continue;
      }
      if (c === '"') { quoted = !quoted; continue; }
      if (quoted) continue;

      if (depth === 1 && c === "[") {
        // Since the last top-level comma (or opening brace): a key and colon.
        const field = take(i);
        envelope += field;
        if (JSON.parse(field.slice(0, field.lastIndexOf(":"))) === "input") {
          input = [];
          inInput = true;
          envelope += "[";
          start++;
        }
      } else if (inInput && depth === 2 && (c === "," || c === "]")) {
        const raw = take(i);
        // Only an empty array may omit a value before the closing bracket.
        if (c === "," || input.length || /[^\t\n\r ]/.test(raw)) {
          input.push(JSON.parse(raw));
          onItem(input, input.length - 1);
        }
        if (c === "]") {
          inInput = false;
          envelope += "]";
        }
        start++;
      } else if ((depth === 0 && c === "{") || (depth === 1 && c === ",")) {
        envelope += take(i + 1);
      }
      if (c === "[" || c === "{") depth++;
      if (c === "]" || c === "}") depth--;
    }
    fragment += text.slice(start);
  }

  function end() {
    if (inInput) throw new SyntaxError("Unfinished input array");
    const payload = JSON.parse(envelope + fragment + decoder.end());
    if (input && Array.isArray(payload?.input)) payload.input = input;
    return payload;
  }
  return { write, end };
}
