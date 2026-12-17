import { createHash } from "node:crypto";
import sharp from "sharp";
import { imageField } from "./copilot.js";

const pngPrefix = "data:image/png;base64,";
const jpegPrefix = "data:image/jpeg;base64,";
const webpPrefix = "data:image/webp;base64,";
const cacheLimit = 32 * 1024 * 1024;

async function compressPng(url) {
  const png = Buffer.from(url.slice(pngPrefix.length), "base64");
  // PNG decoders may silently return only the first frame of an APNG.
  if (png.includes("acTL")) return null;
  const image = sharp(png, { limitInputPixels: 16 * 1024 * 1024 });
  const metadata = await image.metadata();
  // Choose solely from the source pixels, not the size or age of the history.
  const transparent = metadata.hasAlpha && !(await image.stats()).isOpaque;
  image.autoOrient();
  // Compare serialized sizes before allocating base64. A codec can reject a
  // valid PNG (e.g. WebP has a smaller dimension limit than JPEG).
  const jpeg = transparent ? null : await image.clone().jpeg({ quality: 90 }).toBuffer().catch(() => null);
  const webp = await image.webp({ quality: 85, alphaQuality: 100, effort: 3 }).toBuffer().catch(() => null);
  const size = (prefix, data) => data ? prefix.length + 4 * Math.ceil(data.length / 3) : Infinity;
  const jpegSize = size(jpegPrefix, jpeg);
  const webpSize = size(webpPrefix, webp);
  if (Math.min(jpegSize, webpSize) >= url.length) return null;
  return jpegSize <= webpSize ? jpegPrefix + jpeg.toString("base64") : webpPrefix + webp.toString("base64");
}

export function createImageCompressor() {
  // Cache only digests and smaller results, never the source PNGs. Bound the
  // entry count too, since a null result (keep original) costs no image bytes.
  const cache = new Map();
  let bytes = 0;
  function remember(key, encoded) {
    if (cache.has(key) || encoded?.length > cacheLimit) return;
    cache.set(key, encoded);
    bytes += encoded?.length ?? 0;
    while (bytes > cacheLimit || cache.size > 512) {
      const oldest = cache.keys().next().value;
      bytes -= cache.get(oldest)?.length ?? 0;
      cache.delete(oldest);
    }
  }

  // The proxy owns this parsed forwarding copy. Run after old turns are
  // pruned and before individual providers translate message/tool formats.
  return async function compressImages(payload, changes) {
    if (!Array.isArray(payload.input)) return;
    const parts = [];
    for (const item of payload.input) {
      const field = imageField(item);
      if (!field || !Array.isArray(item[field])) continue;
      for (const part of item[field]) {
        if (part?.type === "input_image" && typeof part.image_url === "string" &&
            part.image_url.startsWith(pngPrefix + "iVBORw0KGgo")) parts.push(part);
      }
    }
    if (!parts.length) return;

    const started = performance.now();
    const jpeg = { action: "compress_png_to_jpeg", count: 0, saved_bytes: 0, cache_hits: 0 };
    const webp = { action: "compress_png_to_webp", count: 0, saved_bytes: 0, cache_hits: 0 };
    async function worker() {
      while (parts.length) {
        const part = parts.pop();
        const url = part.image_url;
        const key = createHash("sha256").update(url).digest("hex");
        let encoded = cache.get(key);
        const hit = encoded !== undefined;
        if (hit) {
          cache.delete(key);
          cache.set(key, encoded);
        } else {
          try {
            encoded = await compressPng(url);
          } catch {
            // Invalid, oversized or unsupported PNG: forward the original.
            continue;
          }
          remember(key, encoded);
        }
        if (!encoded) continue;
        part.image_url = encoded;
        const stats = encoded.startsWith(webpPrefix) ? webp : jpeg;
        stats.saved_bytes += url.length - encoded.length;
        stats.count++;
        if (hit) stats.cache_hits++;
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, parts.length) }, worker));
    const duration_ms = Math.round(performance.now() - started);
    for (const stats of [jpeg, webp]) {
      if (stats.count) changes.push({ ...stats, path: "input", duration_ms });
    }
  };
}
