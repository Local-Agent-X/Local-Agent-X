/**
 * The arguments generate_video takes: the schema the model sees, and how a
 * call's raw values are read (models send "" for an option they did not mean
 * to set, and some send an array as a JSON-encoded string).
 *
 * Every parameter description stays within what a small model's schema keeps
 * whole (COMPACT_PARAM_DESCRIPTION_MAX, tier-tool-set.ts): a longer one is cut
 * at its first full stop, which in "grok-imagine-video-1.5" is mid-name. The
 * values xAI allows are named in the text, never as an `enum`: a value outside
 * them is sent, and xAI's own refusal is what the caller reads.
 */

import type { ToolDefinition } from "../../types.js";
import { XAI_VIDEO_ASPECT_RATIOS, XAI_VIDEO_RESOLUTIONS, xaiVideoModelId } from "./xai-video-models.js";

export const GENERATE_VIDEO_PARAMETERS: ToolDefinition["parameters"] = {
  type: "object",
  properties: {
    prompt: {
      type: "string",
      description: "Detailed text description of the video to generate",
    },
    num_frames: {
      type: "number",
      description: "Number of frames (default 49 = ~6 seconds at 8fps, max 81) — local CogVideoX only",
    },
    steps: {
      type: "number",
      description: "Inference steps (default 50, more = higher quality but slower) — local CogVideoX only",
    },
    duration: {
      type: "number",
      description: "Seconds, 1-15 (default 8); at most 10 with reference_images on grok-imagine-video. xAI only.",
    },
    model: {
      type: "string",
      description: "xAI only: grok-imagine-video (default), grok-imagine-video-1.5 (1080p, pinned frames) or grok-imagine-video-1.5-lite.",
    },
    resolution: {
      type: "string",
      description: `${XAI_VIDEO_RESOLUTIONS.slice(0, -1).join(", ")} or ${XAI_VIDEO_RESOLUTIONS.at(-1)}. xAI only; omit for xAI's default.`,
    },
    aspect_ratio: {
      type: "string",
      description: `xAI only: ${XAI_VIDEO_ASPECT_RATIOS.slice(0, -1).join(", ")} or ${XAI_VIDEO_ASPECT_RATIOS.at(-1)}. Default 16:9; ignored with first_frame.`,
    },
    first_frame: {
      type: "string",
      description: "Image the clip opens on exactly (path or https URL). xAI only.",
    },
    last_frame: {
      type: "string",
      description: "Image the clip ends on exactly (path or https URL). grok-imagine-video-1.5 only.",
    },
    reference_images: {
      type: "array",
      items: { type: "string" },
      description: "Images (paths or URLs) guiding style/character: up to 7, or 14 on grok-imagine-video-1.5. xAI only.",
    },
    save_last_frame: {
      type: "boolean",
      description: "Also save the closing frame as a PNG and return its path, for the next clip's first_frame.",
    },
    provider: {
      type: "string",
      description: "Optional. Force a backend for this one video: 'grok' (xAI Grok Imagine) or 'local' (CogVideoX). Omit to use the default. Pass this when the user names a generator.",
    },
  },
  required: ["prompt"],
};

/** The arguments only xAI Grok Imagine acts on. Local CogVideoX takes a prompt
 *  and nothing else, so a call that sets one and lands there is an error, never
 *  a clip that quietly ignored it. */
const XAI_ONLY_ARGS = ["model", "resolution", "aspect_ratio", "first_frame", "last_frame"] as const;

/** A string argument, trimmed; undefined when absent or blank. */
function textArg(value: unknown): string | undefined {
  const s = typeof value === "string" ? value.trim() : "";
  return s || undefined;
}

/** `reference_images` as a list. Grok-4 sometimes sends it as a JSON-encoded
 *  string instead of a real array ("[\"foo.png\"]"); parse both shapes so
 *  either survives. Single string → one ref. Anything else → no refs. */
function referenceImagesArg(rawRefs: unknown): string[] | undefined {
  if (Array.isArray(rawRefs)) return rawRefs.map(String);
  if (typeof rawRefs !== "string" || !rawRefs.trim()) return undefined;
  const t = rawRefs.trim();
  if (t.startsWith("[")) {
    try {
      const parsed = JSON.parse(t);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch { /* not JSON: the string is one reference */ }
  }
  return [t];
}

/** What a call asks of xAI Grok Imagine, read off its raw arguments. */
export interface XaiVideoOptions {
  model: string;
  /** The clip length asked for, in seconds. */
  seconds: number;
  resolution?: string;
  aspectRatio?: string;
  /** The exact opening and closing frames, as the caller named them: a local
   *  path or a URL. */
  firstFrame?: string;
  lastFrame?: string;
  referenceImages?: string[];
  /** Also save the clip's closing frame as a PNG. */
  saveLastFrame: boolean;
}

export function xaiVideoOptions(args: Record<string, unknown>): XaiVideoOptions {
  return {
    model: xaiVideoModelId(args.model),
    seconds: Number(args.duration) || 8,
    resolution: textArg(args.resolution)?.toLowerCase(),
    aspectRatio: textArg(args.aspect_ratio),
    firstFrame: textArg(args.first_frame),
    lastFrame: textArg(args.last_frame),
    referenceImages: referenceImagesArg(args.reference_images),
    saveLastFrame: args.save_last_frame === true,
  };
}

/** The xAI-only arguments a call set, by name. */
export function xaiOnlyArgsSet(args: Record<string, unknown>): string[] {
  return XAI_ONLY_ARGS.filter((name) => textArg(args[name]) !== undefined);
}
