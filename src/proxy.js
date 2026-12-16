import http from "node:http";
import zlib from "node:zlib";
import { buffer } from "node:stream/consumers";
import { createHash } from "node:crypto";
import { URL } from "node:url";
import { request as undiciRequest } from "undici";
import { CredentialUnavailableError } from "./auth.js";
import { normalizeResponseMessageIds } from "./response-stream.js";
import { adaptClaudeRequest, adaptClaudeUpstream, ClaudeRequestError, isClaudeModel } from "./claude.js";
import { adaptGeminiRequest, adaptGeminiUpstream, GeminiRequestError, isGeminiModel } from "./gemini.js";
import { createTelemetry } from "./telemetry.js";
import { adaptCopilotResponses, createResponsesParser, omitPreviousTurnImages } from "./copilot.js";
import { createImageCompressor } from "./copilot-images.js";
import { attachCopilotWebSocket } from "./copilot-websocket.js";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { buildCopilotModelCatalog, validateCodexCatalog } from "./model-catalog.js";

const API_PREFIX = "/openai/v1";

// Unlike /responses, the Copilot Images API keeps the /v1 prefix.
const copilotImageRoutes = new Map([
  ["/openai/v1/images/generations", "/v1/images/generations"],
  ["/openai/v1/images/edits", "/v1/images/edits"]
]);

async function adaptCopilotImageResponse(upstream, telemetry) {
  if (upstream.statusCode !== 200 || !upstream.body ||
      !/^application\/json\b/i.test(upstream.headers["content-type"] ?? "") ||
      ![undefined, "identity"].includes(upstream.headers["content-encoding"])) return upstream;

  // Copilot can report "max" for an auto request. Codex's ImageQuality enum
  // stops at "high"; adapt only the response label, never the rendering request.
  const raw = await buffer(upstream.body);
  let image;
  try { image = JSON.parse(raw); } catch { return { ...upstream, body: [raw] }; }
  if (image?.quality !== "max") return { ...upstream, body: [raw] };

  image.quality = "high";
  const headers = { ...upstream.headers };
  for (const key of ["content-length", "etag", "content-md5", "digest", "content-digest"]) delete headers[key];
  telemetry.event("response.image_quality_mapped", { from: "max", to: "high" });
  return { ...upstream, headers, body: [Buffer.from(JSON.stringify(image))] };
}

function normalizeUpstreamHeaders(incomingHeaders, token) {
  const headers = { ...incomingHeaders };
  delete headers.host;
  delete headers.authorization;
  delete headers["api-key"];
  delete headers["x-codexproxy-client-app"];
  // Undici determines framing for both streamed and rewritten bodies.
  delete headers["transfer-encoding"];
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

function decodeForInspection(body, contentEncoding) {
  const encoding = String(contentEncoding ?? "").trim().toLowerCase();
  switch (encoding) {
    case "":
    case "identity":
      return body;
    case "gzip":
    case "x-gzip":
      return zlib.gunzipSync(body);
    case "deflate":
      return zlib.inflateSync(body);
    case "br":
      return zlib.brotliDecompressSync(body);
    case "zstd":
      return typeof zlib.zstdDecompressSync === "function" ? zlib.zstdDecompressSync(body) : null;
    default:
      return null;
  }
}

// Best effort: returns null when the body is not inspectable JSON, so the request uses the default upstream.
export function extractModel(body, contentEncoding) {
  try {
    const decoded = decodeForInspection(body, contentEncoding);
    if (!decoded) {
      return null;
    }
    const parsed = JSON.parse(decoded.toString("utf8"));
    return typeof parsed?.model === "string" ? parsed.model : null;
  } catch {
    return null;
  }
}

function getUpstreamUrl(requestUrl, config, override) {
  if (config.upstreamProvider === "github-copilot") {
    return new URL(requestUrl.slice("/openai".length), config.upstreamBaseUrl);
  }
  return new URL(`${override ?? config.upstreamBaseUrl}${requestUrl.slice(API_PREFIX.length)}`);
}

async function checkCopilotProxyReady(config, requestImpl, logger) {
  try {
    const headers = config.copilotProxyApiKey
      ? { authorization: `Bearer ${config.copilotProxyApiKey}` }
      : {};
    const upstream = await requestImpl(new URL("models", `${config.upstreamBaseUrl}/`), {
      method: "GET",
      headers,
      headersTimeout: config.upstreamHeadersTimeoutMs,
      bodyTimeout: config.upstreamBodyTimeoutMs
    });
    if (upstream.body?.dump) {
      await upstream.body.dump();
    } else if (upstream.body) {
      for await (const _ of upstream.body) { /* discard model catalog */ }
    }
    return {
      ok: upstream.statusCode >= 200 && upstream.statusCode < 300,
      provider: "github-copilot",
      statusCode: upstream.statusCode
    };
  } catch (error) {
    logger.error?.({
      provider: "github-copilot",
      error: error instanceof Error ? error.name : "UnknownError"
    }, "GitHub Copilot bridge readiness check failed");
    return { ok: false, provider: "github-copilot", error: "upstream_unavailable" };
  }
}

function writeJson(res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function writeContextLengthError(res, message) {
  writeJson(res, 400, { error: { type: "invalid_request_error", code: "context_length_exceeded", message } });
}

class RequestBodyError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function setHighEffort(payload, changes) {
  if (payload.reasoning != null && (typeof payload.reasoning !== "object" || Array.isArray(payload.reasoning))) {
    throw new RequestBodyError(400, "reasoning must be a JSON object");
  }
  payload.reasoning = { ...payload.reasoning, effort: "high" };
  changes.push({ action: "sticky_high", path: "reasoning.effort" });
}

async function prepareNativeResponses(payload, changes, config, compressImages, turnStart = 0) {
  if (config.stickyHighModels?.includes(payload.model)) setHighEffort(payload, changes);
  if (turnStart > 0) {
    const images = omitPreviousTurnImages(payload, turnStart);
    payload = images.payload;
    changes.push(...images.changes);
  }
  await compressImages(payload, changes);
  const claude = isClaudeModel(payload.model) ? adaptClaudeRequest(payload) : undefined;
  const gemini = isGeminiModel(payload.model) ? adaptGeminiRequest(payload) : undefined;
  const adapted = claude ?? gemini ?? adaptCopilotResponses(payload);
  changes.push(...adapted.changes);
  return { payload: adapted.payload, claude, gemini };
}

async function prepareRequestBody(req, config, telemetry, compressImages, imageEndpoint) {
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const pathname = req.url.split("?")[0].replace(/\/$/, "");
  const native = config.upstreamProvider === "github-copilot" && config.copilotTransport === "direct";
  const inference = req.method === "POST" && ["/openai/v1/responses", "/openai/v1/chat/completions"].includes(pathname);
  const adapt = imageEndpoint || (inference && (native || config.stickyHighModels?.length));
  if (!adapt) {
    const inspect = inference
      && (req.headers["content-type"] ?? "application/json").includes("json")
      && (!req.headers["content-encoding"] || req.headers["content-encoding"] === "identity");
    return { body: hasBody ? telemetry.observeRequest(req, inspect) : undefined };
  }

  const contentType = (req.headers["content-type"] ?? "application/json").split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json" && !/^application\/[^\s/]+\+json$/.test(contentType)) {
    throw new RequestBodyError(415, "Request adaptation requires a JSON inference request");
  }
  if (req.headers["content-encoding"] && req.headers["content-encoding"].toLowerCase() !== "identity") {
    throw new RequestBodyError(415, "Request adaptation does not support compressed inference requests");
  }

  const limit = config.stickyHighMaxBodyBytes ?? Infinity;
  const tooLarge = () => new RequestBodyError(413, `Inference request exceeds STICKY_HIGH_MAX_BODY_BYTES (${limit})`);
  if (Number(req.headers["content-length"]) > limit) {
    throw tooLarge();
  }

  const parser = native && pathname === "/openai/v1/responses"
    ? createResponsesParser({ pruneImages: config.copilotOmitPreviousTurnImages }) : null;
  const hash = createHash("sha256");
  let chunks = [];
  let length = 0;
  // Keep the socket open so validation errors can be sent back to the client.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      throw tooLarge();
    }
    hash.update(chunk);
    // Keep exact wire bytes for unmodified requests only. Once an old image
    // is discarded, never retain that history a second time in raw buffers.
    try {
      if (parser?.write(chunk)) chunks = null;
    } catch {
      throw new RequestBodyError(400, "Invalid JSON inference request");
    }
    chunks?.push(chunk);
  }
  telemetry.requestBody(length, hash.digest("hex"));
  let body, payload, turnStart;
  try {
    if (parser) {
      ({ payload, turnStart } = parser.end());
    } else {
      body = Buffer.concat(chunks, length);
      payload = JSON.parse(body.toString("utf8"));
    }
  } catch {
    throw new RequestBodyError(400, "Invalid JSON inference request");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new RequestBodyError(400, "Inference request must be a JSON object");
  }
  telemetry.requestPayload(payload, length);
  const changes = [];
  let claude, gemini;
  if (imageEndpoint) {
    // Codex's image extension sends a fixed model alias and JSON image references.
    // Leave explicit model selections, edit inputs, masks and rendering options intact.
    if (payload.stream === true) throw new RequestBodyError(400, "Copilot Images does not support streaming");
    if (payload.model === "gpt-image-2" && payload.model !== config.copilotImageModel) {
      payload.model = config.copilotImageModel;
      changes.push({ action: "map_image_model", path: "model", model: payload.model });
    }
  } else if (parser) {
    ({ payload, claude, gemini } = await prepareNativeResponses(payload, changes, config, compressImages, turnStart));
  } else if (config.stickyHighModels?.includes(payload.model)) {
    if (pathname === "/openai/v1/responses") {
      setHighEffort(payload, changes);
    } else {
      payload.reasoning_effort = "high";
      changes.push({ action: "sticky_high", path: "reasoning_effort" });
    }
  }
  if (!chunks || changes.length) body = Buffer.from(JSON.stringify(payload));
  else body ??= Buffer.concat(chunks, length);
  telemetry.forwardedPayload(payload, body.length, body, claude?.effort ?? gemini?.effort);
  telemetry.prepared(changes);
  return { body, payload, claude, gemini };
}

export function createProxyServer({ config, tokenManager, copilotClient, routeTable, logger = console, requestImpl = undiciRequest }) {
  if (config.upstreamProvider === "github-copilot" && config.copilotTransport === "direct" && !copilotClient) {
    throw new Error("Native Copilot configuration requires a native Copilot client");
  }
  const compressImages = createImageCompressor();
  const server = http.createServer(async (req, res) => {
    let telemetry;
    const copilotInference = config.upstreamProvider === "github-copilot" && req.method === "POST"
      && req.url?.split("?")[0] === "/openai/v1/responses";
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) { telemetry?.finish("client_disconnected"); abort.abort(); }
    });
    req.on("aborted", () => abort.abort());
    try {
      if (!req.url) {
        writeJson(res, 400, { error: "bad_request", message: "Missing request URL" });
        return;
      }

      if (req.url === "/healthz") {
        writeJson(res, 200, { ok: true });
        return;
      }

      if (req.url.split("?")[0] === "/codex/models") {
        res.setHeader("cache-control", "no-store");
        if (req.method !== "GET") {
          res.setHeader("allow", "GET");
          writeJson(res, 405, { error: "method_not_allowed", message: "Use GET for the Codex model catalog" });
          return;
        }
        if (!config.codexModelCatalogFile) {
          writeJson(res, 503, { error: "catalog_not_configured", message: "Set CODEX_MODEL_CATALOG_FILE to a Codex model catalog" });
          return;
        }
        try {
          let catalog = JSON.parse(await readFile(config.codexModelCatalogFile, "utf8"));
          validateCodexCatalog(catalog);
          if (config.upstreamProvider === "github-copilot") {
            const options = { method: "GET", signal: abort.signal,
              headers: { authorization: `Bearer ${config.copilotProxyApiKey}` },
              headersTimeout: config.upstreamHeadersTimeoutMs, bodyTimeout: config.upstreamBodyTimeoutMs };
            const upstream = copilotClient ? await copilotClient.request("/openai/v1/models", options)
              : await requestImpl(new URL("models", `${config.upstreamBaseUrl}/`), options);
            const chunks = [];
            for await (const chunk of upstream.body) chunks.push(Buffer.from(chunk));
            if (upstream.statusCode !== 200) throw new Error("Copilot model discovery failed");
            catalog = buildCopilotModelCatalog(catalog, JSON.parse(Buffer.concat(chunks).toString("utf8")),
              { native: Boolean(copilotClient) });
          }
          logger.info?.({ event: "catalog.served", model_count: catalog.models.length,
            client_version: new URL(req.url, "http://localhost").searchParams.get("client_version") }, "catalog.served");
          writeJson(res, 200, catalog);
        } catch (error) {
          logger.error?.({ event: "catalog.failed", error: error.name }, "catalog.failed");
          writeJson(res, 503, { error: "catalog_unavailable", message: "The Codex template or upstream model catalog cannot be loaded" });
        }
        return;
      }

      if (req.url === "/readyz") {
        let readiness;
        try {
          readiness = copilotClient ? await copilotClient.checkReady() : tokenManager
            ? await tokenManager.checkReady() : await checkCopilotProxyReady(config, requestImpl, logger);
        } catch (error) {
          logger.error?.({ event: "readiness.failed", provider: config.upstreamProvider,
            transport: config.copilotTransport, error: error.name }, "readiness.failed");
          readiness = { ok: false, provider: config.upstreamProvider,
            error: error instanceof CredentialUnavailableError ? error.code : "upstream_unavailable" };
        }
        writeJson(res, readiness.ok ? 200 : 503, readiness);
        return;
      }

      if (!req.url.startsWith(`${API_PREFIX}/`)) {
        writeJson(res, 404, { error: "not_found", message: "Route not found" });
        return;
      }

      telemetry = createTelemetry(req, logger, { provider: config.upstreamProvider ?? "azure",
        ...(config.upstreamProvider === "github-copilot" ? { transport: config.copilotTransport ?? "bridge" } : {}) });
      res.setHeader("x-codexproxy-request-id", telemetry.requestId);
      const pathname = req.url.split("?")[0];
      const imageEndpoint = copilotClient && copilotImageRoutes.get(pathname);
      if (copilotClient && !imageEndpoint && !["/openai/v1/responses", "/openai/v1/models"].includes(pathname)) {
        throw new RequestBodyError(501, "Unsupported native Copilot endpoint");
      }
      if (copilotClient && req.method !== (pathname === "/openai/v1/models" ? "GET" : "POST")) {
        throw new RequestBodyError(405, "Method not supported for this native Copilot endpoint");
      }
      let { body, payload, claude, gemini } = await prepareRequestBody(req, config, telemetry, compressImages, imageEndpoint);
      const routes = config.upstreamProvider === "github-copilot" ? null : routeTable?.current();
      let model;
      if (routes?.size && body && /json/i.test(req.headers["content-type"] ?? "")) {
        // Reuse an adapted Sticky High payload; otherwise inspect the original
        // bytes for routing without changing their encoding on the wire.
        if (!Buffer.isBuffer(body)) body = await buffer(body);
        model = payload ? payload.model : extractModel(body, req.headers["content-encoding"]);
      }
      const override = typeof model === "string" ? routes.get(model.toLowerCase()) : undefined;
      const upstreamUrl = getUpstreamUrl(req.url, config, override);
      if (routes) telemetry.route(upstreamUrl.host, model);
      telemetry.stage("authentication");
      const token = tokenManager
        ? await tokenManager.getAccessToken()
        : config.copilotProxyApiKey;
      const headers = normalizeUpstreamHeaders(req.headers, token);
      if (Buffer.isBuffer(body)) {
        headers["content-length"] = String(body.length);
      }
      const options = {
        method: req.method,
        headers,
        body,
        headersTimeout: imageEndpoint ? config.copilotImageHeadersTimeoutMs : config.upstreamHeadersTimeoutMs,
        bodyTimeout: config.upstreamBodyTimeoutMs,
        signal: abort.signal
      };
      let upstream;
      if (imageEndpoint) {
        upstream = await copilotClient.request(imageEndpoint, options, telemetry);
        upstream = await adaptCopilotImageResponse(upstream, telemetry);
      } else if (copilotClient) {
        upstream = await copilotClient.request(claude ? "/v1/messages" : gemini ? "/chat/completions" : req.url, { ...options,
          stream: payload?.stream === true,
          hasImages: claude ? payload.messages.some(item => item.content.some(part => part.type === "image" || part.type === "document" || part.type === "tool_result" && part.content.some(p => p.type === "image")))
            : gemini ? payload.messages.some(item => Array.isArray(item.content) && item.content.some(part => part.type === "image_url"))
            : Array.isArray(payload?.input) && payload.input.some(item =>
              Array.isArray(item?.content) && item.content.some(part => part?.type === "input_image"))
        }, telemetry);
        if (claude) upstream = await adaptClaudeUpstream(upstream, claude);
        if (gemini) upstream = await adaptGeminiUpstream(upstream, gemini);
      } else {
        telemetry.stage("upstream_headers");
        upstream = await requestImpl(upstreamUrl, options);
      }

      telemetry.stage("response_stream");
      telemetry.headers(upstream.statusCode, upstream.headers);
      const contextLengthExceeded = copilotInference && upstream.statusCode === 413;
      const normalizeMessages = pathname === "/openai/v1/responses"
        && /^text\/event-stream\b/i.test(upstream.headers["content-type"] ?? "")
        && [undefined, "identity"].includes(upstream.headers["content-encoding"]);
      res.statusCode = upstream.statusCode;
      for (const [key, value] of Object.entries(upstream.headers)) {
        if (value !== undefined && key.toLowerCase() !== "x-codexproxy-request-id"
            && !(contextLengthExceeded && ["content-length", "content-encoding", "transfer-encoding"].includes(key.toLowerCase()))
            && !(normalizeMessages && key.toLowerCase() === "content-length")) {
          res.setHeader(key, value);
        }
      }

      if (contextLengthExceeded) {
        // Keep the upstream status/body in diagnostics, but give Codex the
        // structured error it uses to compact history on the next continuation.
        if (upstream.body) {
          for await (const chunk of upstream.body) telemetry.chunk(chunk);
        }
        telemetry.localStatus(400);
        writeContextLengthError(res, "Copilot rejected the inference request as too large. Compact the conversation or reduce the current input before retrying.");
        telemetry.finish();
        return;
      }

      if (upstream.body) {
        const body = normalizeMessages ? normalizeResponseMessageIds(upstream.body) : upstream.body;
        for await (const chunk of body) {
          telemetry.chunk(chunk);
          if (!res.write(chunk)) await once(res, "drain", { signal: abort.signal });
        }
      }
      res.end();

      telemetry.finish();
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      if (res.headersSent || res.writableEnded) {
        telemetry?.finish("transport_error", error);

        if (!res.writableEnded && !res.destroyed) {
          res.destroy(error instanceof Error ? error : new Error(errorMessage));
        }
        return;
      }

      if (error instanceof RequestBodyError || error instanceof ClaudeRequestError || error instanceof GeminiRequestError) {
        telemetry?.localStatus(error.statusCode);
        telemetry?.finish("request_error", error);
        req.resume();
        writeJson(res, error.statusCode, { error: "invalid_request", message: error.message });
        return;
      }

      if (error instanceof CredentialUnavailableError) {
        telemetry?.localStatus(503);
        telemetry?.finish("authentication_error", error);
        writeJson(res, 503, {
          error: error.code,
          message: error.message
        });
        return;
      }

      // An upstream body can fail before its first chunk. Local JSON errors
      // must not inherit its framing, compression or other response headers.
      for (const name of res.getHeaderNames()) {
        if (name !== "x-codexproxy-request-id") res.removeHeader(name);
      }
      telemetry?.localStatus(502);
      telemetry?.finish("transport_error", error);
      writeJson(res, 502, {
        error: "proxy_error",
        message: errorMessage
      });
    }
  });
  attachCopilotWebSocket(server, {
    config, copilotClient, logger,
    prepare: (payload, changes) => prepareNativeResponses(payload, changes, config, compressImages)
  });
  return server;
}
