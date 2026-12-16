import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ModelRouteTable, parseModelRoutes } from "../src/routes.js";

const FINANCE = "https://financev2.services.ai.azure.com/openai/v1";

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codexproxy-routes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "model-routes.json");
}

// Replace via rename like most editors do, so the change is detected even within the same mtime tick.
function writeAtomic(file, content) {
  const tmp = `${file}.${process.hrtime.bigint()}.tmp`;
  fs.writeFileSync(tmp, typeof content === "string" ? content : JSON.stringify(content));
  fs.renameSync(tmp, file);
}

function captureLogger() {
  const logs = { info: [], error: [] };
  return {
    logs,
    info(meta, message) {
      logs.info.push({ meta, message });
    },
    error(meta, message) {
      logs.error.push({ meta, message });
    }
  };
}

test("parseModelRoutes maps models case-insensitively and normalizes base URLs", () => {
  const routes = parseModelRoutes({
    routes: [
      { models: [" gpt-6.2-sol ", "GPT-6.2-Astra"], baseUrl: "https://financev2.services.ai.azure.com/" },
      { models: ["other"], baseUrl: "https://x.openai.azure.com/openai/v1" }
    ]
  });
  assert.deepEqual(Object.fromEntries(routes), {
    "gpt-6.2-sol": FINANCE,
    "gpt-6.2-astra": FINANCE,
    other: "https://x.openai.azure.com/openai/v1"
  });
  assert.equal(parseModelRoutes({ routes: [] }).size, 0);
});

test("parseModelRoutes rejects malformed documents", () => {
  const url = "https://a.openai.azure.com";
  assert.throws(() => parseModelRoutes([]), /JSON object/);
  assert.throws(() => parseModelRoutes({}), /"routes" array/);
  assert.throws(() => parseModelRoutes({ routes: [null] }), /routes\[0\] must be an object/);
  assert.throws(() => parseModelRoutes({ routes: [{ models: ["a"] }] }), /routes\[0\]\.baseUrl must be a string/);
  assert.throws(() => parseModelRoutes({ routes: [{ models: ["a"], baseUrl: "bad" }] }), /must be an absolute URL/);
  assert.throws(() => parseModelRoutes({ routes: [{ models: [], baseUrl: url }] }), /non-empty array/);
  assert.throws(() => parseModelRoutes({ routes: [{ models: [" "], baseUrl: url }] }), /non-empty strings/);
  assert.throws(
    () => parseModelRoutes({ routes: [{ models: ["a"], baseUrl: url }, { models: ["A"], baseUrl: url }] }),
    /Duplicate model in routes file: A/
  );
});

test("missing routes file means no overrides", (t) => {
  const table = new ModelRouteTable({ filePath: tempFile(t), logger: captureLogger() }).init();
  assert.equal(table.current().size, 0);
});

test("invalid routes file fails at startup", (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, "{ not json");
  assert.throws(() => new ModelRouteTable({ filePath: file }).init(), /Invalid JSON/);
  fs.writeFileSync(file, JSON.stringify({ routes: [{ models: ["a"], baseUrl: "bad" }] }));
  assert.throws(() => new ModelRouteTable({ filePath: file }).init(), /must be an absolute URL/);
});

test("routes file changes are picked up without restart and bad edits keep the last good routes", (t) => {
  const file = tempFile(t);
  const logger = captureLogger();
  const table = new ModelRouteTable({ filePath: file, logger }).init();
  assert.equal(table.current().size, 0);

  writeAtomic(file, { routes: [{ models: ["gpt-6.2-sol"], baseUrl: "https://financev2.services.ai.azure.com" }] });
  assert.equal(table.current().get("gpt-6.2-sol"), FINANCE);
  assert.equal(logger.logs.info.at(-1).message, "Model routes reloaded");

  writeAtomic(file, "{ broken");
  assert.equal(table.current().get("gpt-6.2-sol"), FINANCE);
  assert.equal(logger.logs.error.length, 1);
  assert.match(logger.logs.error[0].message, /keeping previous routes/);
  table.current();
  assert.equal(logger.logs.error.length, 1, "an unchanged bad file is reported once");

  writeAtomic(file, {
    routes: [{ models: ["gpt-6.2-sol", "gpt-6.2-astra"], baseUrl: "https://financev2.services.ai.azure.com" }]
  });
  assert.equal(table.current().get("gpt-6.2-astra"), FINANCE);

  fs.rmSync(file);
  assert.equal(table.current().size, 0);
});
