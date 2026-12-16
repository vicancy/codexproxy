import fs from "node:fs";
import { normalizeBaseUrl } from "./config.js";

const MISSING = "missing";

// Expected shape: { "routes": [ { "models": ["<deployment>", ...], "baseUrl": "https://<resource>..." } ] }
// Model names are matched case-insensitively against the request body "model" field.
export function parseModelRoutes(document) {
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new Error("Model routes file must contain a JSON object");
  }
  if (!Array.isArray(document.routes)) {
    throw new Error('Model routes file must contain a "routes" array');
  }

  const routes = new Map();
  document.routes.forEach((route, index) => {
    const where = `routes[${index}]`;
    if (!route || typeof route !== "object") {
      throw new Error(`${where} must be an object`);
    }
    if (typeof route.baseUrl !== "string") {
      throw new Error(`${where}.baseUrl must be a string`);
    }
    const baseUrl = normalizeBaseUrl(route.baseUrl.trim(), `${where}.baseUrl`);
    if (!Array.isArray(route.models) || route.models.length === 0) {
      throw new Error(`${where}.models must be a non-empty array`);
    }
    for (const model of route.models) {
      if (typeof model !== "string" || model.trim() === "") {
        throw new Error(`${where}.models must contain non-empty strings`);
      }
      const key = model.trim().toLowerCase();
      if (routes.has(key)) {
        throw new Error(`Duplicate model in routes file: ${model}`);
      }
      routes.set(key, baseUrl);
    }
  });
  return routes;
}

// Re-reads the routes file whenever it changes, so edits apply without restarting the service.
export class ModelRouteTable {
  constructor({ filePath, logger = console, fsImpl = fs }) {
    this.filePath = filePath;
    this.logger = logger;
    this.fs = fsImpl;
    this.routes = new Map();
    this.signature = null;
  }

  readSignature() {
    try {
      const stat = this.fs.statSync(this.filePath);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch (error) {
      if (error?.code === "ENOENT") {
        return MISSING;
      }
      throw error;
    }
  }

  loadRoutes(signature) {
    if (signature === MISSING) {
      return new Map();
    }
    const text = this.fs.readFileSync(this.filePath, "utf8");
    let document;
    try {
      document = JSON.parse(text);
    } catch (error) {
      throw new Error(`Invalid JSON: ${error.message}`);
    }
    return parseModelRoutes(document);
  }

  // Startup load: invalid files fail fast so misconfiguration is visible immediately.
  init() {
    const signature = this.readSignature();
    this.routes = this.loadRoutes(signature);
    this.signature = signature;
    return this;
  }

  // Runtime reload: an invalid edit is logged and the last good routes stay active.
  current() {
    let signature;
    try {
      signature = this.readSignature();
    } catch (error) {
      this.logger.error?.({ file: this.filePath, error: String(error) }, "Model routes file stat failed");
      return this.routes;
    }
    if (signature === this.signature) {
      return this.routes;
    }

    this.signature = signature;
    try {
      this.routes = this.loadRoutes(signature);
      this.logger.info?.(
        { file: this.filePath, modelRoutes: Object.fromEntries(this.routes) },
        "Model routes reloaded"
      );
    } catch (error) {
      this.logger.error?.(
        { file: this.filePath, error: error instanceof Error ? error.message : String(error) },
        "Model routes reload failed; keeping previous routes"
      );
    }
    return this.routes;
  }
}
