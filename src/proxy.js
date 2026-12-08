import http from "node:http";
import zlib from "node:zlib";
import { URL } from "node:url";
import { request as undiciRequest } from "undici";
import { CredentialUnavailableError } from "./auth.js";
import { applyImageBudget, DEFAULT_MAX_REQUEST_IMAGES } from "./image-budget.js";

const API_PREFIX = "/openai/v1";

function normalizeUpstreamHeaders(incomingHeaders, token) {
  const headers = { ...incomingHeaders };
  delete headers.host;
  delete headers.authorization;
  delete headers["api-key"];
  headers.authorization = `Bearer ${token}`;
  return headers;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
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

// Best effort: malformed/unsupported bodies retain the existing pass-through behavior.
function inspectJson(body, contentEncoding) {
  try {
    const decoded = decodeForInspection(body, contentEncoding);
    if (!decoded) {
      return null;
    }
    return JSON.parse(decoded.toString("utf8"));
  } catch {
    return null;
  }
}

export function extractModel(body, contentEncoding) {
  const parsed = inspectJson(body, contentEncoding);
  return typeof parsed?.model === "string" ? parsed.model : null;
}

function writeJson(res, statusCode, body) {
  // Local errors must not inherit upstream body framing or compression.
  for (const headerName of res.getHeaderNames()) {
    res.removeHeader(headerName);
  }
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

export function createProxyServer({ config, tokenManager, routeTable, logger = console, requestImpl = undiciRequest }) {
  return http.createServer(async (req, res) => {
    try {
      if (!req.url) {
        writeJson(res, 400, { error: "bad_request", message: "Missing request URL" });
        return;
      }

      if (req.url === "/healthz") {
        writeJson(res, 200, { ok: true });
        return;
      }

      if (req.url === "/readyz") {
        const readiness = await tokenManager.checkReady();
        writeJson(res, 200, readiness);
        return;
      }

      if (!req.url.startsWith(`${API_PREFIX}/`)) {
        writeJson(res, 404, { error: "not_found", message: "Route not found" });
        return;
      }

      const token = await tokenManager.getAccessToken();
      const headers = normalizeUpstreamHeaders(req.headers, token);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      let body = hasBody ? req : undefined;
      let model = null;
      let baseUrl = config.upstreamBaseUrl;

      const isJson = /json/i.test(req.headers["content-type"] ?? "");
      const modelRoutes = routeTable?.current() ?? new Map();
      const pathname = req.url.split("?", 1)[0];
      const maxImages = config.maxRequestImages ?? DEFAULT_MAX_REQUEST_IMAGES;
      const enforceImageBudget = req.method === "POST" && maxImages > 0 &&
        (pathname === `${API_PREFIX}/responses` || pathname === `${API_PREFIX}/responses/compact`);
      if (hasBody && isJson && (modelRoutes.size > 0 || enforceImageBudget)) {
        body = await readBody(req);
        const parsed = inspectJson(body, req.headers["content-encoding"]);
        model = typeof parsed?.model === "string" ? parsed.model : null;
        baseUrl = (model && modelRoutes.get(model.toLowerCase())) ?? config.upstreamBaseUrl;
        if (enforceImageBudget && parsed) {
          const budget = applyImageBudget(parsed, maxImages);
          if (budget.removed > 0) {
            body = Buffer.from(JSON.stringify(parsed), "utf8");
            // Rewritten bodies are sent as plain JSON; never retain stale compression/framing.
            delete headers["content-encoding"];
            delete headers["content-md5"];
            delete headers["digest"];
            logger.info?.({ method: req.method, path: req.url, model, maxImages, ...budget }, "Request image budget applied");
          }
        } else if (enforceImageBudget && parsed === null) {
          logger.info?.({ method: req.method, path: req.url }, "Image budget skipped: request body is not inspectable JSON");
        }
        delete headers["transfer-encoding"];
        headers["content-length"] = String(body.length);
      }

      const upstreamUrl = new URL(`${baseUrl}${req.url.slice(API_PREFIX.length)}`);

      const upstream = await requestImpl(upstreamUrl, {
        method: req.method,
        headers,
        body,
        headersTimeout: config.upstreamHeadersTimeoutMs,
        bodyTimeout: config.upstreamBodyTimeoutMs
      });

      res.statusCode = upstream.statusCode;
      for (const [key, value] of Object.entries(upstream.headers)) {
        if (value !== undefined) {
          res.setHeader(key, value);
        }
      }

      if (upstream.body) {
        for await (const chunk of upstream.body) {
          res.write(chunk);
        }
      }
      res.end();

      logger.info?.(
        {
          method: req.method,
          path: req.url,
          model,
          upstream: upstreamUrl.host,
          statusCode: upstream.statusCode
        },
        "Upstream request completed"
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      if (res.headersSent || res.writableEnded) {
        logger.error?.(
          { method: req.method, path: req.url, error: errorMessage },
          "Proxy request failed after response started"
        );

        if (!res.writableEnded && !res.destroyed) {
          res.destroy(error instanceof Error ? error : new Error(errorMessage));
        }
        return;
      }

      if (error instanceof CredentialUnavailableError) {
        writeJson(res, 503, {
          error: error.code,
          message: error.message
        });
        return;
      }

      logger.error?.({ method: req.method, path: req.url, error: errorMessage }, "Proxy request failed");
      writeJson(res, 502, {
        error: "proxy_error",
        message: errorMessage
      });
    }
  });
}
