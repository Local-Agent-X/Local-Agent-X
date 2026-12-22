/**
 * What each xAI Grok Imagine video model takes, and the request body a call
 * becomes. The table is xAI's video docs as read on 2026-12-22 (docs.x.ai →
 * model capabilities → video, and the /v1/videos/generations reference).
 *
 * Only what the docs state as a hard per-model limit is checked here: how many
 * reference images, how long a clip with them may be, and which models pin a
 * closing frame. Resolution is never judged on this side: what a model, a mode
 * or an account may render is xAI's answer, returned as xAI words it. A model
 * id that is not in the table is sent as given, with no limits of ours.
 */

export interface XaiVideoModel {
  /** Most reference images one request may carry; 0 when the model takes none. */
  maxReferenceImages: number;
  /** Longest clip, in seconds, when reference images are supplied. */
  maxSecondsWithReferences: number;
  /** Takes a pinned closing frame (`last_frame`). */
  lastFrame: boolean;
  /** Takes a pinned opening frame (`image`) together with reference images. */
  firstFrameWithReferences: boolean;
}

/** The model a call that names none gets: the one every call used before the
 *  tool took a `model`. */
export const DEFAULT_XAI_VIDEO_MODEL = "grok-imagine-video";

export const XAI_VIDEO_MODELS: Readonly<Record<string, XaiVideoModel>> = {
  "grok-imagine-video": { maxReferenceImages: 7, maxSecondsWithReferences: 10, lastFrame: false, firstFrameWithReferences: false },
  "grok-imagine-video-1.5": { maxReferenceImages: 14, maxSecondsWithReferences: 15, lastFrame: true, firstFrameWithReferences: true },
  "grok-imagine-video-1.5-lite": { maxReferenceImages: 0, maxSecondsWithReferences: 15, lastFrame: false, firstFrameWithReferences: false },
};

/** The `duration` range of the endpoint, in seconds, whatever the model. */
const MIN_SECONDS = 1;
const MAX_SECONDS = 15;

/** The values the endpoint lists for `resolution` and `aspect_ratio`. */
export const XAI_VIDEO_RESOLUTIONS = ["480p", "720p", "1080p"] as const;
export const XAI_VIDEO_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"] as const;

/** The model id a call asked for. "1.5" and "1.5-lite" are the short names of
 *  the two 1.5 models; anything else is the id as given. */
export function xaiVideoModelId(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!s) return DEFAULT_XAI_VIDEO_MODEL;
  return /^1\.5(-lite)?$/.test(s) ? `grok-imagine-video-${s}` : s;
}

export interface XaiVideoRequest {
  model: string;
  prompt: string;
  /** The clip length the call asked for, in seconds. */
  seconds: number;
  resolution?: string;
  aspectRatio?: string;
  /** URL (or data URL) of the exact opening frame. */
  firstFrame?: string;
  /** URL (or data URL) of the exact closing frame. */
  lastFrame?: string;
  /** URLs (or data URLs) of the reference images. */
  referenceImages: string[];
}

export type XaiVideoBody =
  | { body: Record<string, unknown>; seconds: number; durationNote?: string }
  | { error: string };

/** The models of the table that pass `has`, as a phrase for an error. */
function modelsThat(has: (m: XaiVideoModel) => boolean): string {
  return Object.entries(XAI_VIDEO_MODELS).filter(([, m]) => has(m)).map(([id]) => id).join(" and ");
}

/** Why the docs say `model` cannot take this request, or null. */
function refusedByModel(req: XaiVideoRequest, m: XaiVideoModel): string | null {
  const refs = req.referenceImages.length;
  if (refs > m.maxReferenceImages) {
    const others = Object.entries(XAI_VIDEO_MODELS)
      .filter(([id, o]) => id !== req.model && o.maxReferenceImages >= refs)
      .map(([id, o]) => `${id} takes up to ${o.maxReferenceImages}`);
    const limit = m.maxReferenceImages === 0 ? "takes no reference images" : `takes up to ${m.maxReferenceImages} reference images`;
    return `${req.model} ${limit} (got ${refs})${others.length ? `; ${others.join(", ")}` : ""}.`;
  }
  if (req.lastFrame && !m.lastFrame) {
    return `${req.model} cannot pin a last frame; ${modelsThat((o) => o.lastFrame)} can.`;
  }
  if (req.firstFrame && refs > 0 && !m.firstFrameWithReferences) {
    return `${req.model} cannot take a first frame together with reference images; ${modelsThat((o) => o.firstFrameWithReferences)} can, or pass only one of the two.`;
  }
  return null;
}

/**
 * The /v1/videos/generations body of a request, or the reason xAI's docs say
 * the chosen model cannot take it. A length outside what the model allows is
 * brought inside it and named in `durationNote`, so the result says the clip
 * is not the length that was asked for.
 */
export function xaiVideoBody(req: XaiVideoRequest): XaiVideoBody {
  const known = XAI_VIDEO_MODELS[req.model];
  if (known) {
    const refused = refusedByModel(req, known);
    if (refused) return { error: `xAI's video docs: ${refused}` };
  }
  const cap = known && req.referenceImages.length > 0 ? known.maxSecondsWithReferences : MAX_SECONDS;
  const asked = Math.floor(req.seconds);
  const seconds = Math.max(MIN_SECONDS, Math.min(cap, asked));
  const durationNote = seconds === asked
    ? undefined
    : cap < MAX_SECONDS && asked > cap
      ? `asked for ${asked}s; ${req.model} makes at most ${cap}s with reference images`
      : `asked for ${asked}s; xAI makes ${MIN_SECONDS}-${MAX_SECONDS}s`;

  const body: Record<string, unknown> = { model: req.model, prompt: req.prompt, duration: seconds };
  if (req.resolution) body.resolution = req.resolution;
  if (req.aspectRatio) body.aspect_ratio = req.aspectRatio;
  if (req.firstFrame) body.image = { url: req.firstFrame };
  if (req.lastFrame) body.last_frame = { url: req.lastFrame };
  if (req.referenceImages.length > 0) body.reference_images = req.referenceImages.map((url) => ({ url }));
  return { body, seconds, durationNote };
}
