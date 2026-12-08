import { DEFAULT_MAX_REQUEST_IMAGES } from "./image-budget.js";

const DEFAULTS = {
  LISTEN_HOST: "127.0.0.1",
  LISTEN_PORT: "17777",
  UPSTREAM_AOAI_BASE_URL: "https://pmagent2.openai.azure.com/openai/v1",
  MODEL_ROUTES_FILE: "/etc/codexproxy/model-routes.json",
  AZURE_OPENAI_SCOPE: "https://cognitiveservices.azure.com/.default",
  TOKEN_REFRESH_BUFFER_MS: String(5 * 60 * 1000),
  UPSTREAM_HEADERS_TIMEOUT_MS: String(10 * 60 * 1000),
  UPSTREAM_BODY_TIMEOUT_MS: String(30 * 60 * 1000)
};

// Accepts either a bare resource origin or a URL that already ends with /openai/v1.
export function normalizeBaseUrl(raw, name) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be an absolute URL, got: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${name} must be an absolute URL, got: ${raw}`);
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${pathname === "" ? "/openai/v1" : pathname}`;
}

function parsePositiveInt(env, name, fallback) {
  const raw = env[name] ?? fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return value;
}

export function loadConfig(env = process.env) {
  const listenHost = env.LISTEN_HOST ?? DEFAULTS.LISTEN_HOST;
  const listenPort = parsePositiveInt(env, "LISTEN_PORT", DEFAULTS.LISTEN_PORT);

  const upstreamBaseUrl = normalizeBaseUrl(
    env.UPSTREAM_AOAI_BASE_URL ?? DEFAULTS.UPSTREAM_AOAI_BASE_URL,
    "UPSTREAM_AOAI_BASE_URL"
  );
  const modelRoutesFile = env.MODEL_ROUTES_FILE || DEFAULTS.MODEL_ROUTES_FILE;

  const scope = env.AZURE_OPENAI_SCOPE ?? DEFAULTS.AZURE_OPENAI_SCOPE;
  const tokenRefreshBufferMs = parsePositiveInt(env, "TOKEN_REFRESH_BUFFER_MS", DEFAULTS.TOKEN_REFRESH_BUFFER_MS);
  const upstreamHeadersTimeoutMs = parsePositiveInt(env, "UPSTREAM_HEADERS_TIMEOUT_MS", DEFAULTS.UPSTREAM_HEADERS_TIMEOUT_MS);
  const upstreamBodyTimeoutMs = parsePositiveInt(env, "UPSTREAM_BODY_TIMEOUT_MS", DEFAULTS.UPSTREAM_BODY_TIMEOUT_MS);

  const maxRequestImages = Number(env.MAX_REQUEST_IMAGES ?? DEFAULT_MAX_REQUEST_IMAGES);
  if (!Number.isSafeInteger(maxRequestImages) || maxRequestImages < 0 || maxRequestImages > 50 || env.MAX_REQUEST_IMAGES?.trim() === "") {
    throw new Error("MAX_REQUEST_IMAGES must be an integer from 0 to 50 (0 disables trimming)");
  }

  return {
    maxRequestImages,
    listenHost,
    listenPort,
    upstreamBaseUrl,
    modelRoutesFile,
    scope,
    tokenRefreshBufferMs,
    upstreamHeadersTimeoutMs,
    upstreamBodyTimeoutMs
  };
}
