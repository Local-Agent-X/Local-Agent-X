/**
 * Facts read off a saved video file: the frame size its MP4 header declares,
 * and its closing frame as a PNG. generate_video reports the first so the
 * resolution a provider actually rendered is never taken on its word, and
 * saves the second on request so the next clip can open on it.
 */

import { existsSync } from "node:fs";
import { onlyThisInput } from "../../ffmpeg-input.js";
import { runFfmpeg } from "../../ffmpeg-run.js";

/** The child boxes of an MP4 box body spanning [start, end) of `buf`. A size
 *  of 1 is the 64-bit form, 0 runs to the end; a box that would run past its
 *  parent ends the walk. */
function* mp4Boxes(buf: Buffer, start: number, end: number): Generator<{ type: string; start: number; end: number }> {
  let at = start;
  while (at + 8 <= end) {
    const size32 = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    let header = 8;
    let size = size32;
    if (size32 === 1) {
      if (at + 16 > end) return;
      size = Number(buf.readBigUInt64BE(at + 8));
      header = 16;
    } else if (size32 === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) return;
    yield { type, start: at + header, end: at + size };
    at += size;
  }
}

/**
 * Width and height of the first video track of an MP4, from its track header
 * (`moov` → `trak` → `tkhd`, whose last two fields are the size as 16.16
 * fixed point). An audio track's header carries 0x0 and is skipped. Null when
 * the bytes are not an MP4 or hold no sized track.
 */
export function mp4FrameSize(buf: Buffer): { width: number; height: number } | null {
  for (const moov of mp4Boxes(buf, 0, buf.length)) {
    if (moov.type !== "moov") continue;
    for (const trak of mp4Boxes(buf, moov.start, moov.end)) {
      if (trak.type !== "trak") continue;
      for (const tkhd of mp4Boxes(buf, trak.start, trak.end)) {
        if (tkhd.type !== "tkhd" || tkhd.end - tkhd.start < 8) continue;
        const width = buf.readUInt32BE(tkhd.end - 8) >>> 16;
        const height = buf.readUInt32BE(tkhd.end - 4) >>> 16;
        if (width > 0 && height > 0) return { width, height };
      }
    }
  }
  return null;
}

/**
 * Save the closing frame of `videoPath` as a PNG beside it (`clip.mp4` →
 * `clip_last.png`). ffmpeg decodes the final second and each frame overwrites
 * the one before, so what is left on disk is the last. Without ffmpeg, or when
 * it fails, the video stands and `reason` says why there is no frame.
 */
export async function saveLastFrame(videoPath: string): Promise<{ path: string } | { reason: string }> {
  const framePath = videoPath.replace(/\.[^.\\/]+$/, "") + "_last.png";
  try {
    await runFfmpeg(["-loglevel", "error", "-y", "-sseof", "-1", ...onlyThisInput(videoPath), "-update", "1", framePath], null, 60_000);
  } catch (e) {
    const message = (e as Error).message;
    return { reason: /ENOENT|spawn/i.test(message) ? `ffmpeg is not available (${message})` : message };
  }
  return existsSync(framePath) ? { path: framePath } : { reason: "ffmpeg wrote no frame" };
}
