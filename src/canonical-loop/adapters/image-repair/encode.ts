/**
 * Reading and re-encoding one image for the repair, with sharp (already a
 * dependency, loaded lazily like every other user of it). sharp decodes and
 * encodes on libuv's worker threads, so a large image does not hold the event
 * loop; what runs here on the main thread is a base64 decode and a file read.
 */
import { readFile } from "node:fs/promises";

/** An image as the repair sees it: its bytes and the type it was labelled. */
export interface ImageBytes {
  bytes: Buffer;
  /** The data URL's own type; absent for a file, which the transport sniffs. */
  labelled?: string;
}

/** What decoding found: its real type and its size. */
export interface ImageFacts {
  mime: string;
  width: number;
  height: number;
  hasAlpha: boolean;
}

/** Where a re-encoded image must land. */
export interface FitTarget {
  maxEdge?: number;
  maxBytes?: number;
  formats: readonly string[];
}

const DATA_URL = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s;

/** The bytes of a data URL or a file; null when there are none to read. */
export async function loadImage(src: { dataUrl?: string; filePath?: string }): Promise<ImageBytes | null> {
  if (src.dataUrl) {
    const m = DATA_URL.exec(src.dataUrl);
    if (!m) return null;
    return { bytes: Buffer.from(m[2], "base64"), ...(m[1] ? { labelled: normalMime(m[1]) } : {}) };
  }
  if (!src.filePath) return null;
  try { return { bytes: await readFile(src.filePath) }; } catch { return null; }
}

/** How many bytes `n` raw bytes take as base64. */
export function base64Length(n: number): number {
  return Math.ceil(n / 3) * 4;
}

function normalMime(mime: string): string {
  const m = mime.trim().toLowerCase();
  return m === "image/jpg" ? "image/jpeg" : m;
}

/** The image's header: its type and size. Null when it is not an image. */
export async function imageHeader(bytes: Buffer): Promise<ImageFacts | null> {
  const sharp = (await import("sharp")).default;
  try {
    const meta = await sharp(bytes).metadata();
    if (!meta.format || !meta.width || !meta.height) return null;
    return { mime: normalMime(`image/${meta.format}`), width: meta.width, height: meta.height, hasAlpha: meta.hasAlpha === true };
  } catch {
    return null;
  }
}

/** The header, once the whole image decoded: a truncated or corrupt file is
 *  null here though its header reads. */
export async function decodedImage(bytes: Buffer): Promise<ImageFacts | null> {
  const facts = await imageHeader(bytes);
  if (!facts) return null;
  const sharp = (await import("sharp")).default;
  try {
    await sharp(bytes).stats();
    return facts;
  } catch {
    return null;
  }
}

/**
 * The image re-encoded inside `target`, turned upright: PNG when it has
 * transparency and the wire reads PNG, JPEG otherwise. Each try that is still
 * over the byte limit goes again at 70% of the side, a few times at most.
 * `startEdge` caps the first try's side below the target's. Null when it
 * cannot be decoded or made to fit.
 */
export async function fitImage(bytes: Buffer, target: FitTarget, startEdge?: number): Promise<{ dataUrl: string; mime: string } | null> {
  const facts = await imageHeader(bytes);
  if (!facts) return null;
  const sharp = (await import("sharp")).default;
  const png = facts.hasAlpha && target.formats.includes("image/png");
  const mime = png ? "image/png" : "image/jpeg";
  let edge = Math.min(Math.max(facts.width, facts.height), target.maxEdge ?? Infinity, startEdge ?? Infinity);
  try {
    for (let tries = 0; tries < 6 && edge >= 16; tries++) {
      const resized = sharp(bytes).rotate().resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true });
      const out = await (png ? resized.png({ compressionLevel: 9 }) : resized.flatten({ background: "#ffffff" }).jpeg({ quality: 85 })).toBuffer();
      if (target.maxBytes === undefined || base64Length(out.length) <= target.maxBytes) {
        return { dataUrl: `data:${mime};base64,${out.toString("base64")}`, mime };
      }
      edge = Math.floor(edge * 0.7);
    }
  } catch {
    return null;
  }
  return null;
}
