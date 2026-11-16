// A public API price index, independent of the proxy's upstream billing plan.
// Only these static documentation URLs are fetched; no local request data leaves the dashboard.
const verifiedAt = "2026-10-19T00:00:00.000Z";
export const githubCopilotPricingUrl = "https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing";
const openAiRates = [
  { model: "gpt-6-astra", input: 10, cached: 1, cache_write: 12.5, output: 50 },
  { model: "gpt-6.1-sol", input: 2, cached: 0.1, cache_write: 2.5, output: 10 },
  { model: "gpt-6-luna", input: 0.1, cached: 0.01, cache_write: 0.125, output: 0.5 }
].map(rate => ({ ...rate, source: `https://developers.openai.com/api/docs/models/${rate.model}`,
  updated_at: verifiedAt, origin: "bundled", long_context: { threshold: 272000, input_multiplier: 2, output_multiplier: 1.5 } }));
// GitHub Copilot bills Claude Opus 5.5 at provider list price, with one tier across its full context window.
const githubRates = [
  { model: "claude-opus-5-5", label: "Claude Opus 5.5", input: 4, cached: 0.2, cache_write: 5, output: 20 }
].map(rate => ({ ...rate, source: githubCopilotPricingUrl, updated_at: "2026-10-28T00:00:00.000Z", origin: "bundled", long_context: null }));
export const publicPriceSnapshot = [...openAiRates, ...githubRates];

const githubColumns = ["Model", "Release status", "Category", "Tier", "Threshold (input tokens)", "Input", "Cached input", "Cache write", "Output"];
const cellText = html => html.replace(/<[^>]+>/g, " ").replace(/&(?:nbsp|#160);/gi, " ").replace(/&gt;/gi, ">")
  .replace(/&lt;/gi, "<").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
const cells = (html, tag) => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi"))].map(m => cellText(m[1]));

function parseGithubCopilotPrice(html, source) {
  // Read the model's own table row and verify the column order before trusting any price.
  const rows = [...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)].flatMap(([table]) => {
    const header = cells(table, "th");
    return [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(m => ({ header, row: cells(m[1], "td") }))
      .filter(r => r.row[0] === source.label);
  });
  if (!rows.length) throw new Error("Public pricing page format changed");
  // A separately priced long-context tier is not representable as this model's single fixed rate.
  if (rows.length !== 1 || rows[0].header.join("|") !== githubColumns.join("|") || rows[0].row.length !== githubColumns.length ||
    rows[0].row[3] !== "Default" || rows[0].row[4] !== "Not applicable") throw new Error("Public pricing rules unavailable");
  const numbers = rows[0].row.slice(5).map(v => /^\$\d+(?:\.\d+)?$/.test(v) ? Number(v.slice(1)) : NaN);
  if (numbers.some(v => !Number.isFinite(v) || v <= 0 || v > 1000000)) throw new Error("Invalid public pricing values");
  const [input, cached, cache_write, output] = numbers;
  return { model: source.model, label: source.label, input, cached, cache_write, output, source: source.source, long_context: null };
}

export function parsePublicPrice(html, model) {
  const source = publicPriceSnapshot.find(r => r.model === model);
  if (!source) throw new Error("Unsupported public model");
  if (source.source === githubCopilotPricingUrl) return parseGithubCopilotPrice(html, source);
  const text = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
    .replace(/&(?:nbsp|#160);/gi, " ").replace(/\s+/g, " ");
  // Anchor to the model's text-token card, never its comparison, Batch or Fast tables.
  const section = text.match(/Pricing is based[\s\S]*?(Text tokens Per 1M tokens[\s\S]*?)Modalities/i)?.[1];
  if (!section || !text.includes(model)) throw new Error("Public pricing page format changed");
  const prices = section.match(/^Text tokens Per 1M tokens Input \$([\d.]+) Cached input \$([\d.]+) Cache writes \$([\d.]+) Output \$([\d.]+)\b/);
  const tier = section.match(/Prompts with more than ([\d.]+)K input tokens are priced at ([\d.]+)x input and cache rates and ([\d.]+)x output for the full request/i);
  if (!prices || !tier) throw new Error("Public pricing rules unavailable");
  const numbers = [...prices.slice(1), ...tier.slice(1)].map(Number);
  if (numbers.some(v => !Number.isFinite(v) || v <= 0 || v > 1000000)) throw new Error("Invalid public pricing values");
  const [input, cached, cache_write, output, threshold, input_multiplier, output_multiplier] = numbers;
  return { model, input, cached, cache_write, output, source: source.source,
    long_context: { threshold: threshold * 1000, input_multiplier, output_multiplier } };
}

async function readPage(response) {
  if (!response.ok) throw new Error("Public pricing fetch failed");
  let size = 0; const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 2000000) throw new Error("Public pricing page too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createPublicPricing(store, { fetcher = fetch, now = Date.now } = {}) {
  const saved = store.get("public_prices_v1", {});
  let state = { rates: publicPriceSnapshot.map(base => {
    const cached = saved.rates?.find(r => r.model === base.model);
    return cached ? { ...cached, source: base.source, origin: "cached" } : { ...base };
  }), checked_at: saved.checked_at ?? null, error: saved.error ?? null };
  let pending, stopped = false;
  const controller = new AbortController();
  const snapshot = () => structuredClone({ ...state, currency: "USD", tier: "Standard", refresh_hours: 24 });
  return {
    snapshot,
    refresh({ force = false } = {}) {
      if (pending) return pending;
      const age = now() - Date.parse(state.checked_at);
      if (stopped || (state.checked_at && age < (force ? 60000 : 86400000))) return Promise.resolve(snapshot());
      pending = (async () => {
        const results = await Promise.allSettled(publicPriceSnapshot.map(async base => {
          const response = await fetcher(base.source, { redirect: "error",
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) });
          const rate = parsePublicPrice(await readPage(response), base.model);
          return { ...rate, updated_at: new Date(now()).toISOString(), origin: "live" };
        }));
        if (stopped) return snapshot();
        const failed = [];
        const rates = results.map((result, i) => {
          if (result.status === "fulfilled") return result.value;
          failed.push(publicPriceSnapshot[i].model);
          return state.rates[i];
        });
        state = { rates, checked_at: new Date(now()).toISOString(),
          error: failed.length ? `Public price update failed; keeping previous prices: ${failed.join(", ")}` : null };
        store.set("public_prices_v1", state);
        return snapshot();
      })().finally(() => { pending = null; });
      return pending;
    },
    stop() { stopped = true; controller.abort(); }
  };
}
