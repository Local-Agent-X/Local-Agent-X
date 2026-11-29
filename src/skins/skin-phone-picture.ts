/**
 * A skin's background picture made small enough for a phone: the paired phone
 * shows the same themes as the desktop and fetches the picture over the broker
 * tunnel, whose answers are base64 and capped, so it gets a webp no longer than
 * PHONE_PICTURE_MAX on its long side instead of the original file. The theme's
 * own phone picture (a tall one) is used when it has one, else the window's. A
 * video background has no picture here: the phone shows that theme's colors alone.
 * The phone also reads a theme's own effect code here, to run in its sandboxed view.
 */
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { builtinSkinsDir, findAnySkin, isBuiltinSkin } from "./builtin-skins.js";
import { skinDir } from "./skin-store.js";
import { SKIN_CODE_FILE } from "./skin-files.js";

/** The long side of a phone picture, in pixels. */
export const PHONE_PICTURE_MAX = 1440;

const PICTURE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

/** The last few pictures made, by skin and version: a phone asks again on every return to the app. */
const made = new Map<string, Buffer>();
const KEEP = 4;

const isPicture = (file: string | undefined): file is string =>
  !!file && PICTURE_EXT.has((file.split(".").pop() ?? "").toLowerCase());

/** The phone-sized webp of a skin's phone picture, else of its background; null when
 *  it has no picture (none, or only a video). */
export async function phoneSkinPicture(ref: string): Promise<Buffer | null> {
  const skin = findAnySkin(ref);
  if (!skin) return null;
  const dir = isBuiltinSkin(skin) ? join(builtinSkinsDir(), skin.slug) : skinDir(skin.slug);
  const source = [skin.phoneBackground, skin.background].find((f) => isPicture(f) && existsSync(join(dir, f)));
  if (!source) return null;
  const file = join(dir, source);
  const key = `${skin.slug}@${skin.updatedAt}@${source}`;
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

/** A skin's own effect code (a built-in one's too), for the paired phone to run in
 *  its sandboxed view; null when it has none. Only the one file name the code is
 *  stored under is read, so no other file of the folder is reachable this way. */
export function skinEffectCode(ref: string): string | null {
  const skin = findAnySkin(ref);
  if (!skin || skin.code !== SKIN_CODE_FILE) return null;
  const dir = isBuiltinSkin(skin) ? join(builtinSkinsDir(), skin.slug) : skinDir(skin.slug);
  const file = join(dir, SKIN_CODE_FILE);
  return existsSync(file) ? readFileSync(file, "utf-8") : null;
}
