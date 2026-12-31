/**
 * The images an xAI video request carries, as xAI takes them: a local file
 * becomes a data URL (xAI cannot reach this machine), a URL is passed as it
 * is. Reference images guide the look and may be guessed from the chat when
 * the prompt points at one (generate-video.ts, before the call is judged); a pinned first or last frame is exact, so it is
 * never guessed and a path that names no file is an error.
 */

import { solidDataUrl } from "./solid-background.js";
import { imageFileToDataUrl } from "./shared.js";
import { resolveLocalImagePath } from "../shared/media-path.js";

/** The reference images of a video request, as xAI takes them: a local file
 *  becomes a data URL, anything else is passed through. `sources` names each
 *  one for the tool's result. */
export async function videoReferenceImages(
  referenceImageUrls: string[] | undefined,
  sessionId: string | undefined,
  args: Record<string, unknown> = {},
): Promise<{ refs: string[]; sources: string[] }> {
  const refs: string[] = [];
  const refSources: string[] = []; // for telemetry in the result
  for (const raw of referenceImageUrls || []) {
    const u = (raw || "").trim();
    if (!u) continue;
    const local = resolveLocalImagePath(u, sessionId);
    if (local) {
      refs.push(await imageFileToDataUrl(local, args));
      refSources.push(local);
      continue;
    }
    // External http(s) URL or unknown shape — pass through and let xAI decide.
    refs.push(await solidDataUrl(u));
    refSources.push(u);
  }
  return { refs, sources: refSources };
}

/** A pinned frame as xAI takes it: a local file as a data URL, an http(s) or
 *  data URL as given. Anything else is a path that names no file here, and an
 *  error: a frame the caller asked for exactly is never dropped or guessed. */
export async function pinnedFrame(arg: string, raw: string, sessionId: string | undefined, args: Record<string, unknown> = {}): Promise<{ url: string; source: string } | { error: string }> {
  const local = resolveLocalImagePath(raw, sessionId);
  if (local) return { url: await imageFileToDataUrl(local, args), source: local };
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
