import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, normalizeBaseUrl } from "../src/config.js";

test("default config keeps the original upstream and the default routes file path", () => {
  const config = loadConfig({});
  assert.equal(config.upstreamBaseUrl, "https://pmagent2.openai.azure.com/openai/v1");
  assert.equal(config.modelRoutesFile, "/etc/codexproxy/model-routes.json");
  assert.equal(loadConfig({ MODEL_ROUTES_FILE: "/tmp/r.json" }).modelRoutesFile, "/tmp/r.json");
});

test("normalizeBaseUrl appends /openai/v1 to a bare origin and trims trailing slashes", () => {
  assert.equal(normalizeBaseUrl("https://a.services.ai.azure.com", "X"), "https://a.services.ai.azure.com/openai/v1");
  assert.equal(normalizeBaseUrl("https://a.services.ai.azure.com/", "X"), "https://a.services.ai.azure.com/openai/v1");
  assert.equal(normalizeBaseUrl("https://a.openai.azure.com/openai/v1/", "X"), "https://a.openai.azure.com/openai/v1");
  assert.throws(() => normalizeBaseUrl("not-a-url", "X"), /X must be an absolute URL/);
  assert.throws(() => normalizeBaseUrl("ftp://a", "X"), /X must be an absolute URL/);
});
