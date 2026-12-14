import { createHash } from "node:crypto";
import sharp from "sharp";
import { imageField } from "./copilot.js";

const pngPrefix = "data:image/png;base64,";
const jpegPrefix = "data:image/jpeg;base64,";
const cacheLimit = 32 * 1024 * 1024;

async function smallerJpeg(url) {
  const png = Buffer.from(url.slice(pngPrefix.length), "base64");
  // PNG decoders may silently return only the first frame of an APNG.
  if (png.includes("acTL")) return null;
  const image = sharp(png, { limitInputPixels: 16 * 1024 * 1024 });
  const metadata = await image.metadata();
  if (metadata.hasAlpha && !(await image.stats()).isOpaque) return null;
  const jpeg = await image.autoOrient().jpeg({ quality: 90 }).toBuffer();
  if (jpegPrefix.length + 4 * Math.ceil(jpeg.length / 3) >= url.length) return null;
  return jpegPrefix + jpeg.toString("base64");
}

export function createImageCompressor() {
  // Cache only digests and smaller results, never the source PNGs. Bound the
  // entry count too, since a null result (keep original) costs no JPEG bytes.
  const cache = new Map();
  let bytes = 0;
  function remember(key, jpeg) {
    if (cache.has(key) || jpeg?.length > cacheLimit) return;
    cache.set(key, jpeg);
    bytes += jpeg?.length ?? 0;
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
    let count = 0, saved = 0, hits = 0;
    async function worker() {
      while (parts.length) {
        const part = parts.pop();
        const url = part.image_url;
        const key = createHash("sha256").update(url).digest("hex");
        let jpeg = cache.get(key);
        if (jpeg !== undefined) {
          hits++;
          cache.delete(key);
          cache.set(key, jpeg);
        } else {
          try {
            jpeg = await smallerJpeg(url);
          } catch {
            // Invalid, oversized or unsupported PNG: forward the original.
            continue;
          }
          remember(key, jpeg);
        }
        if (!jpeg) continue;
        part.image_url = jpeg;
        saved += url.length - jpeg.length;
        count++;
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, parts.length) }, worker));
    if (count) changes.push({ action: "compress_png_to_jpeg", path: "input", count,
      saved_bytes: saved, cache_hits: hits, duration_ms: Math.round(performance.now() - started) });
  };
}
