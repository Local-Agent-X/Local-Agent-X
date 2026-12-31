/**
 * The images an xAI video request carries, as xAI takes them: a local file
 * becomes a data URL (xAI cannot reach this machine), a URL is passed as it
 * is. Reference images guide the look and may be guessed from the chat when
 * the prompt points at one; a pinned first or last frame is exact, so it is
 * never guessed and a path that names no file is an error.
 */

import { createLogger } from "../../logger.js";
import { solidDataUrl } from "./solid-background.js";
import { imageFileToDataUrl, findRecentLocalImage, PROMPT_REFS_EARLIER_IMAGE } from "./shared.js";
import { resolveLocalImagePath } from "../shared/media-path.js";

const xaiLogger = createLogger("image-tools.xai");

/** The reference images of a video request, as xAI takes them: a local file
 *  becomes a data URL, anything else is passed through. With none given, a
 *  prompt that points at an earlier image and `allowFallback`, the most recent
 *  local image is used (`usedFallback`). `sources` names each one for the
 *  tool's result. */
export async function videoReferenceImages(
  prompt: string,
  referenceImageUrls: string[] | undefined,
  sessionId: string | undefined,
  allowFallback: boolean,
): Promise<{ refs: string[]; sources: string[]; usedFallback: boolean }> {
  const refs: string[] = [];
  const refSources: string[] = []; // for telemetry in the result
  for (const raw of referenceImageUrls || []) {
    const u = (raw || "").trim();
    if (!u) continue;
    const local = resolveLocalImagePath(u, sessionId);
    if (local) {
      refs.push(await imageFileToDataUrl(local));
      refSources.push(local);
      continue;
    }
    // External http(s) URL or unknown shape — pass through and let xAI decide.
    refs.push(await solidDataUrl(u));
    refSources.push(u);
  }

  // Layer 3: if Grok passed no refs but the prompt references "this photo /
  // the image / her" etc., fall back to the most recent local image. This
  // is the safety net for Grok-4's unreliable tool-use — when it forgets
  // to thread the attached image into a follow-up generate_video call. A call
  // that pins a frame named its image itself, so nothing is guessed for it.
  let usedFallback = false;
  if (allowFallback && refs.length === 0 && PROMPT_REFS_EARLIER_IMAGE.test(prompt)) {
    const recent = findRecentLocalImage();
    if (recent) {
      refs.push(await imageFileToDataUrl(recent));
      refSources.push(recent);
      usedFallback = true;
      xaiLogger.info(`[xai-video] auto-using recent local image as ref: ${recent}`);
    }
  }
  return { refs, sources: refSources, usedFallback };
}

/** A pinned frame as xAI takes it: a local file as a data URL, an http(s) or
 *  data URL as given. Anything else is a path that names no file here, and an
 *  error: a frame the caller asked for exactly is never dropped or guessed. */
export async function pinnedFrame(arg: string, raw: string, sessionId: string | undefined): Promise<{ url: string; source: string } | { error: string }> {
  const local = resolveLocalImagePath(raw, sessionId);
  if (local) return { url: await imageFileToDataUrl(local), source: local };
  if (/^(https?:\/\/|data:image\/)/i.test(raw)) return { url: await solidDataUrl(raw), source: raw.startsWith("data:") ? "an inline image" : raw };
  return { error: `${arg}: no image file at "${raw}". Pass a path to an existing image or an https URL.` };
}

/** What the result says about the images a clip was made from. Grok needs to
 *  see whether a reference was used, where it came from, and whether it was
 *  the auto-fallback, so it can report correctly (and if the wrong image got
 *  auto-picked, the user can correct on the next turn). */
export function videoImageLines(first: string | undefined, last: string | undefined, refSources: string[], usedFallback: boolean): string[] {
  const refLine = refSources.length > 0
    ? `Reference image used: ${refSources.join(", ")}${usedFallback ? " (auto-selected from chat — Grok did not pass it explicitly)" : ""}`
    : `Reference image used: none${first || last ? "" : " (text-to-video only)"}`;
  return [
    ...(first ? [`First frame: ${first}`] : []),
    ...(last ? [`Last frame pinned: ${last}`] : []),
    refLine,
  ];
}
