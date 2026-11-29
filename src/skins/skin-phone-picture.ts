/**
 * A skin's background picture made small enough for a phone: the paired phone
 * shows the same themes as the desktop and fetches the picture over the broker
 * tunnel, whose answers are base64 and capped, so it gets a webp no longer than
 * PHONE_PICTURE_MAX on its long side instead of the original file. A video
 * background has no picture here: the phone shows that theme's colors alone.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { builtinSkinsDir, findAnySkin, isBuiltinSkin } from "./builtin-skins.js";
import { skinDir } from "./skin-store.js";

/** The long side of a phone picture, in pixels. */
export const PHONE_PICTURE_MAX = 1440;

const PICTURE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/** The last few pictures made, by skin and version: a phone asks again on every return to the app. */
const made = new Map<string, Buffer>();
const KEEP = 4;

/** The phone-sized webp of a skin's background, or null when it has no picture (none, or a video). */
export async function phoneSkinPicture(ref: string): Promise<Buffer | null> {
  const skin = findAnySkin(ref);
  if (!skin?.background) return null;
  const ext = (skin.background.split(".").pop() ?? "").toLowerCase();
  if (!PICTURE_EXT.has(ext)) return null;
  const file = join(isBuiltinSkin(skin) ? join(builtinSkinsDir(), skin.slug) : skinDir(skin.slug), skin.background);
  if (!existsSync(file)) return null;
  const key = `${skin.slug}@${skin.updatedAt}@${skin.background}`;
  const cached = made.get(key);
  if (cached) return cached;
  const sharp = (await import("sharp")).default;
  const out = await sharp(await readFile(file))
    .rotate()
    .resize({ width: PHONE_PICTURE_MAX, height: PHONE_PICTURE_MAX, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
  made.set(key, out);
  while (made.size > KEEP) made.delete(made.keys().next().value as string);
  return out;
}
