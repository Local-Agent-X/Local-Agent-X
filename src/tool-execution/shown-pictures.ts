/**
 * The pictures a tool result showed the model, kept so the chat can show them
 * too.
 *
 * A look tool (view_image, a screenshot, a page capture, a video's frames)
 * hands the model the picture's bytes and the reader nothing: the chat said
 * "read 1 file" and the owner could not see what the agent was looking at
 * (2026-12-30, the owner: "when the agent takes screen shots we see a small
 * picture in chat that we can click on and make big").
 *
 * Each picture is saved once under the uploads folder, named by what it holds.
 * The chat's /uploads/ route then serves it, live and when the chat is opened
 * again, and it is the picture the model saw, never the file as it is now: a
 * screenshot's path is written over by the next one, and a capture of the
 * screen never had a file. Looking at the same picture twice keeps one copy.
 *
 * A picture the chat already shows whole is not kept a second time: a result
 * that delivers an image file (`_media`: generate_image, edit_image,
 * send_image) has its own preview.
 *
 * A copy goes 15 days after it was last looked at (`pruneShownPictures`, run by
 * the daily upkeep job): it answers "what was the agent looking at?", which is
 * asked during a run or in the days after, and each is about a megabyte. The
 * chat stays as it was; a thumbnail whose copy is gone is not drawn.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { uploadsDir } from "../config.js";
import { createLogger } from "../logger.js";
import type { ToolResult } from "../types.js";

const logger = createLogger("tool-execution.shown-pictures");

/** The kinds the chat draws as a picture, by the ending each is saved under. */
const ENDING_BY_MIME: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/** One call's pictures past this many are not kept: a video sampled into
 *  dozens of frames is a strip nobody reads, and each is a file. */
export const MAX_SHOWN_PICTURES = 12;

/** A kept picture's name under /uploads/, and nothing else: what the chat is
 *  told (`metadata.pictures`) is checked against it before it is drawn. */
export const SHOWN_PICTURE_NAME = /^shown-[0-9a-f]{32}\.(?:png|jpg|webp|gif)$/;

/**
 * Keep the pictures `result` showed the model and return their names under
 * /uploads/, in the order shown. A picture that cannot be saved is left out:
 * the call itself worked, and a thumbnail the chat cannot draw is not a failed
 * tool.
 */
export async function keepShownPictures(result: ToolResult, dir: string = uploadsDir()): Promise<string[]> {
  if (result._media?.kind === "image") return [];
  const shown = result._image ? [result._image] : result._images ?? [];
  const names: string[] = [];
  for (const picture of shown.slice(0, MAX_SHOWN_PICTURES)) {
    const ending = ENDING_BY_MIME[picture.mime];
    if (!ending || !picture.b64) continue;
    const bytes = Buffer.from(picture.b64, "base64");
    if (bytes.length === 0) continue;
    const name = `shown-${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.${ending}`;
    try {
      const file = join(dir, name);
      if (existsSync(file)) {
        // Looked at again: its days start over, so a new chat's thumbnail is
        // never deleted for the picture having first been seen long ago.
        const now = new Date();
        await utimes(file, now, now);
      } else {
        await mkdir(dir, { recursive: true });
        await writeFile(file, bytes);
      }
      names.push(name);
    } catch (e) {
      logger.warn(`[shown-pictures] could not keep ${name}: ${(e as Error).message}`);
    }
  }
  return names;
}

/** How long a kept picture stays after it was last looked at (owner's call,
 *  2026-12-30: "might as well go 15 days then if the agents just looking at it
 *  one time"). */
export const SHOWN_PICTURE_RETENTION_MS = 15 * 24 * 60 * 60 * 1000;

export interface ShownPicturePruneResult {
  deleted: number;
  bytes: number;
  failed: number;
}

/**
 * Delete the kept pictures last looked at more than `maxAgeMs` ago. Only a file
 * with a kept picture's name goes: the uploads folder also holds what the user
 * attached and the screenshots a tool saved by path, and none of those is
 * touched.
 */
export async function pruneShownPictures(
  now: number = Date.now(),
  maxAgeMs: number = SHOWN_PICTURE_RETENTION_MS,
  dir: string = uploadsDir(),
): Promise<ShownPicturePruneResult> {
  const result: ShownPicturePruneResult = { deleted: 0, bytes: 0, failed: 0 };
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    // No uploads folder yet: nothing was ever kept.
    return result;
  }
  const cutoff = now - maxAgeMs;
  for (const name of names) {
    if (!SHOWN_PICTURE_NAME.test(name)) continue;
    const file = join(dir, name);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.mtimeMs >= cutoff) continue;
      await unlink(file);
      result.deleted++;
      result.bytes += info.size;
    } catch (e) {
      result.failed++;
      logger.warn(`[shown-pictures] could not delete ${name}: ${(e as Error).message}`);
    }
  }
  return result;
}
