/**
 * What each provider wire takes in images, as its provider documents it. The
 * repair (index.ts) shrinks an image to these when the provider refuses one as
 * too large, converts one to a format listed here when it cannot read it, and
 * keeps at most `maxCount` when a request carries too many. A wire whose
 * provider documents no limit has none here, and a refusal on it is answered
 * from the refusal's own words (repair-plan.ts).
 *
 * Sizes are base64 bytes, the way every wire carries an inline image.
 */
import { isLocalModelEndpoint } from "../../../local-runtimes/model-endpoint.js";

export interface WireImageLimits {
  /** Where the numbers come from. */
  source: string;
  /** Longest side in pixels. */
  maxEdge?: number;
  /** A tighter longest side once a request carries more than `over` images. */
  manyImages?: { over: number; maxEdge: number };
  /** One image. */
  maxImageBytes?: number;
  /** Every image in one request together. */
  maxTotalBytes?: number;
  /** Images in one request. */
  maxCount?: number;
  /** The image types it reads inline. */
  formats: readonly string[];
}

const MB = 1024 * 1024;

/** The wires that carry images: one per provider family. */
export const IMAGE_LIMITS = {
  anthropic: {
    source: "Claude vision docs: 5 MB per image, 8000 px (2000 px once a request has more than 20 images), 100 images per request, 32 MB per request; JPEG, PNG, GIF, WebP",
    maxEdge: 8000,
    manyImages: { over: 20, maxEdge: 2000 },
    maxImageBytes: 5 * MB,
    maxTotalBytes: 32 * MB,
    maxCount: 100,
    formats: ["image/jpeg", "image/png", "image/gif", "image/webp"],
  },
  openai: {
    source: "OpenAI vision docs (Chat Completions and the Responses API Codex rides): 50 MB and 500 images per request; PNG, JPEG, WebP, GIF; high detail scales an image to fit 2048 px",
    maxEdge: 2048,
    maxTotalBytes: 50 * MB,
    maxCount: 500,
    formats: ["image/png", "image/jpeg", "image/webp", "image/gif"],
  },
  xai: {
    source: "xAI image understanding docs: 20 MiB per image; JPEG and PNG only",
    maxImageBytes: 20 * MB,
    formats: ["image/jpeg", "image/png"],
  },
  gemini: {
    source: "Gemini image understanding docs: inline data up to 20 MB per request, 3,600 images per request; PNG, JPEG, WebP, HEIC, HEIF",
    maxTotalBytes: 20 * MB,
    maxCount: 3600,
    formats: ["image/png", "image/jpeg", "image/webp"],
  },
  "openai-compatible": {
    source: "No documented limit (Ollama, llama.cpp, vLLM, LM Studio, Cerebras, a custom endpoint); PNG and JPEG are the types every one of them decodes",
    formats: ["image/png", "image/jpeg"],
  },
} as const satisfies Record<string, WireImageLimits>;

export type ImageWire = keyof typeof IMAGE_LIMITS;

/** Which wire an OpenAI-compatible base URL is, by its host. */
export function imageWireForBaseURL(baseURL: string | undefined): ImageWire {
  if (!baseURL || isLocalModelEndpoint(baseURL)) return "openai-compatible";
  let host = "";
  try { host = new URL(baseURL).hostname.toLowerCase(); } catch { return "openai-compatible"; }
  if (host === "api.openai.com") return "openai";
  if (host === "api.x.ai") return "xai";
  if (host === "generativelanguage.googleapis.com") return "gemini";
  return "openai-compatible";
}

/** The longest side and the bytes one image may have in a request of `count`. */
export function perImageLimits(limits: WireImageLimits, count: number): { maxEdge?: number; maxBytes?: number } {
  const edge = limits.manyImages && count > limits.manyImages.over ? limits.manyImages.maxEdge : limits.maxEdge;
  const share = limits.maxTotalBytes !== undefined ? Math.floor(limits.maxTotalBytes / Math.max(1, count)) : undefined;
  const bytes = [limits.maxImageBytes, share].filter((n): n is number => n !== undefined);
  return { ...(edge !== undefined ? { maxEdge: edge } : {}), ...(bytes.length > 0 ? { maxBytes: Math.min(...bytes) } : {}) };
}
