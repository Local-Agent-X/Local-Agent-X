/**
 * A skin's own files: its background (a picture or a short video), a tall
 * picture for the paired phone, and the code of a custom moving layer. They are copied into the skin's folder
 * (skin-store.ts), never pointed at where they came from, so a cleared
 * uploads folder never breaks a skin and sync carries them along.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { writeValidatedFile } from "../security/layer/index.js";
import { moveToTrash } from "../safe-delete.js";
import { tombstoneLibraryItemEagerly } from "../sync/tombstones.js";
import { findSkin, MAX_SKIN_SOUNDS, skinDir, writeSkin, type Skin } from "./skin-store.js";
import { SKIN_ASSET_EXT, SKIN_STYLE_FILE, checkSkinStyle, styleFiles } from "./skin-style.js";
import { SKIN_OVERLAY_FILE, normalizeOverlay } from "./skin-overlay.js";

/** What the window can paint behind itself. No SVG: it is a document. */
export const SKIN_BACKGROUND_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".mp4", ".webm"] as const;
/** Sync carries files up to 10 MB (sync/constants.ts MAX_FILE_SIZE). */
export const MAX_SKIN_FILE_BYTES = 10_000_000;
export const MAX_SKIN_CODE_CHARS = 60_000;
/** The one name a skin's effect code is stored under. */
export const SKIN_CODE_FILE = "effect.js";
/** The code a theme may carry, each run only in the sandboxed frame: the moving layer's and the overlay's. */
export const SKIN_SCRIPT_FILES: readonly string[] = [SKIN_CODE_FILE, SKIN_OVERLAY_FILE];

/** Why `code` is not drawing code the sandboxed frame can run, or null when it is. */
export function drawCodeProblem(code: string): string | null {
  if (!code.trim()) return "The code is empty.";
  if (code.length > MAX_SKIN_CODE_CHARS) return `The code is ${code.length} characters; the limit is ${MAX_SKIN_CODE_CHARS}.`;
  if (!/\bfunction\s+draw\s*\(|\bdraw\s*=/.test(code)) return "The code must define draw(ctx, s, dt).";
  return null;
}

function known(ref: string): Skin {
  const skin = findSkin(ref);
  if (!skin) throw new Error(`No saved theme "${ref}".`);
  return skin;
}

const stamped = (skin: Skin, change: Partial<Skin>): Skin => {
  const saved = { ...skin, ...change, updatedAt: new Date().toISOString() };
  writeSkin(saved);
  return saved;
};

/** Which picture of a skin: the window's, or the paired phone's (a tall one, see Skin.phoneBackground). */
export type SkinScreen = "window" | "phone";
/** A phone picture is a still: the phone draws no video. */
export const SKIN_PHONE_BACKGROUND_EXT = [".png", ".jpg", ".jpeg", ".gif", ".webp"] as const;

const SCREEN_FILE = { window: "background", phone: "phone-background" } as const;
const SCREEN_FIELD = { window: "background", phone: "phoneBackground" } as const;

/** Copy a picture (or, for the window, a video) in as the skin's background
 *  for that screen, replacing the last one. */
export async function setSkinBackground(ref: string, file: { name: string; data: Buffer }, screen: SkinScreen = "window"): Promise<Skin> {
  const skin = known(ref);
  const ext = extname(file.name).toLowerCase();
  const allowed: readonly string[] = screen === "phone" ? SKIN_PHONE_BACKGROUND_EXT : SKIN_BACKGROUND_EXT;
  if (!allowed.includes(ext)) {
    throw new Error(`A ${screen === "phone" ? "phone picture" : "background"} can be ${allowed.join(", ")}; not ${ext || "a file without an extension"}.`);
  }
  if (file.data.length > MAX_SKIN_FILE_BYTES) {
    throw new Error(`That file is ${Math.round(file.data.length / 1e6)} MB; a background can be up to 10 MB so it syncs. A shorter or smaller video works.`);
  }
  const dir = skinDir(skin.slug);
  mkdirSync(dir, { recursive: true });
  const stem = SCREEN_FILE[screen];
  const name = `${stem}${ext}`;
  // A background of another type would be left behind under its own name.
  for (const f of readdirSync(dir)) if (f.startsWith(`${stem}.`) && f !== name) await moveToTrash(join(dir, f), `skin_file:${skin.slug}`);
  writeValidatedFile(join(dir, name), file.data);
  return stamped(skin, { [SCREEN_FIELD[screen]]: name });
}

/** Take that screen's background out, to the trash. */
export async function clearSkinBackground(ref: string, screen: SkinScreen = "window"): Promise<Skin> {
  const skin = known(ref);
  const file = skin[SCREEN_FIELD[screen]];
  if (!file) return skin;
  const path = join(skinDir(skin.slug), file);
  if (existsSync(path)) await moveToTrash(path, `skin_file:${skin.slug}`);
  return stamped(skin, { [SCREEN_FIELD[screen]]: undefined });
}

/**
 * Save the code of the skin's own moving layer and turn it on. The code never
 * runs in the app's window: public/js/skin-effect-frame.js runs it in a
 * sandboxed frame with no origin and no network, so what is written here can
 * draw and nothing else.
 */
export function setSkinEffectCode(ref: string, code: string): Skin {
  const skin = known(ref);
  const problem = drawCodeProblem(code);
  if (problem) throw new Error(problem.replace("The code", "The effect code"));
  const dir = skinDir(skin.slug);
  mkdirSync(dir, { recursive: true });
  writeValidatedFile(join(dir, SKIN_CODE_FILE), code);
  const base = skin.effect ?? { density: 1, speed: 1, size: 1, reactive: false };
  return stamped(skin, { code: SKIN_CODE_FILE, effect: { ...base, kind: "custom" } });
}

/**
 * Save a theme's overlay (skin-overlay.ts): its code, where it sits and its
 * click spots. Code given replaces overlay.js; without code only the place
 * and spots change. remove takes the overlay out, its code to the trash.
 */
export async function setSkinOverlay(ref: string, change: { code?: string; place?: Record<string, unknown>; remove?: boolean }): Promise<Skin> {
  const skin = known(ref);
  const path = join(skinDir(skin.slug), SKIN_OVERLAY_FILE);
  if (change.remove) {
    if (existsSync(path)) await moveToTrash(path, `skin_file:${skin.slug}`);
    return stamped(skin, { overlay: undefined });
  }
  if (change.code !== undefined) {
    const problem = drawCodeProblem(change.code);
    if (problem) throw new Error(problem.replace("The code", "The overlay code"));
  } else if (!skin.overlay) throw new Error("This theme has no overlay yet; give its code first.");
  const overlay = normalizeOverlay({ ...skin.overlay, ...change.place }, SKIN_OVERLAY_FILE);
  if (change.code !== undefined) {
    mkdirSync(skinDir(skin.slug), { recursive: true });
    writeValidatedFile(path, change.code);
  }
  return stamped(skin, { overlay });
}

/** What a theme's notification sound can be: what the app window can play. */
export const SKIN_SOUND_EXT = [".mp3", ".wav", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".flac", ".webm"] as const;
/** A notification sound plays at most 8 s (the desktop app cuts it off), and
 *  8 s of uncompressed WAV is 1.4 MB. A theme's sounds travel with it (sync
 *  carries the theme's folder), so a full set of ten stays near 20 MB at most. */
export const MAX_SKIN_SOUND_BYTES = 2 * 1024 * 1024;

/** The name a sound is stored under in the theme's folder: `sound-` and the
 *  file's own name made safe, so it never takes a background's or code's name.
 *  A name that already starts so (a built-in theme's, copied) is kept. */
export function skinSoundFileName(original: string): string {
  const ext = extname(original).toLowerCase();
  const stem = original.slice(0, original.length - ext.length).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80);
  return stem.startsWith("sound-") ? `${stem}${ext}` : `sound-${stem || "1"}${ext}`;
}

/** Copy a sound into the theme, one of the notification sounds it ships. A
 *  sound of the same name is replaced. */
export function addSkinSound(ref: string, file: { name: string; data: Buffer }): Skin {
  const skin = known(ref);
  const ext = extname(file.name).toLowerCase();
  if (!(SKIN_SOUND_EXT as readonly string[]).includes(ext)) {
    throw new Error(`A theme's sound can be ${SKIN_SOUND_EXT.join(", ")}; not ${ext || "a file without an extension"}.`);
  }
  if (!file.data.length) throw new Error("That sound file is empty.");
  if (file.data.length > MAX_SKIN_SOUND_BYTES) throw new Error("That sound is over 2 MB. Only its first 8 seconds play, so a short MP3 or WAV is plenty.");
  const name = skinSoundFileName(file.name);
  const sounds = skin.sounds ?? [];
  if (!sounds.includes(name) && sounds.length >= MAX_SKIN_SOUNDS) throw new Error(`A theme can have up to ${MAX_SKIN_SOUNDS} sounds. Remove one first.`);
  const dir = skinDir(skin.slug);
  mkdirSync(dir, { recursive: true });
  writeValidatedFile(join(dir, name), file.data);
  return stamped(skin, { sounds: sounds.includes(name) ? sounds : [...sounds, name] });
}

/** Take one of the theme's sounds out, to the trash. */
export async function removeSkinSound(ref: string, name: string): Promise<Skin> {
  const skin = known(ref);
  const sounds = skin.sounds ?? [];
  if (!sounds.includes(name)) return skin;
  const path = join(skinDir(skin.slug), name);
  if (existsSync(path)) await moveToTrash(path, `skin_file:${skin.slug}`);
  const left = sounds.filter((s) => s !== name);
  return stamped(skin, { sounds: left.length ? left : undefined });
}

/** Remove a whole skin: its folder goes to the trash (recoverable there),
 *  and a tombstone tells the user's other machines to drop their copy. */
export async function removeSkin(ref: string): Promise<Skin> {
  const skin = known(ref);
  const trashed = await moveToTrash(skinDir(skin.slug), `skin_remove:${skin.slug}`);
  if (!trashed && existsSync(skinDir(skin.slug))) throw new Error(`Theme "${skin.name}" could not be moved to the trash.`);
  tombstoneLibraryItemEagerly(getLaxDir(), "skins", skin.slug);
  return skin;
}

/** The names of a skin's files, for a stylesheet's url() check. */
export function skinFileNames(slug: string): Set<string> {
  const dir = skinDir(slug);
  return new Set(existsSync(dir) ? readdirSync(dir).filter((f) => f !== "skin.json" && !f.startsWith(".")) : []);
}

/**
 * Save the skin's stylesheet (skin-style.ts checks it first) and turn it on
 * with the skin. Empty text takes the stylesheet out.
 */
export async function setSkinStyle(ref: string, css: string): Promise<Skin> {
  const skin = known(ref);
  const path = join(skinDir(skin.slug), SKIN_STYLE_FILE);
  if (!css.trim()) {
    if (existsSync(path)) await moveToTrash(path, `skin_file:${skin.slug}`);
    return stamped(skin, { style: undefined });
  }
  checkSkinStyle(css, skinFileNames(skin.slug));
  mkdirSync(skinDir(skin.slug), { recursive: true });
  writeValidatedFile(path, css);
  return stamped(skin, { style: SKIN_STYLE_FILE });
}

/** Copy a picture or font in for the stylesheet to use by name. Replaces a file of that name. */
export function addSkinFile(ref: string, file: { name: string; data: Buffer }): Skin {
  const skin = known(ref);
  const ext = extname(file.name).toLowerCase();
  if (!(SKIN_ASSET_EXT as readonly string[]).includes(ext)) throw new Error(`A theme's stylesheet can use ${SKIN_ASSET_EXT.join(", ")} files; not ${ext || "a file without an extension"}.`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(file.name) || file.name.includes("..")) throw new Error(`"${file.name}" is not a usable file name: letters, digits, dots, dashes and underscores only.`);
  if (file.data.length > MAX_SKIN_FILE_BYTES) throw new Error(`That file is ${Math.round(file.data.length / 1e6)} MB; a theme's files can be up to 10 MB so they sync.`);
  mkdirSync(skinDir(skin.slug), { recursive: true });
  writeValidatedFile(join(skinDir(skin.slug), file.name), file.data);
  return stamped(skin, {});
}

/** Take a picture or font out, to the trash; refused while the stylesheet still uses it. */
export async function removeSkinFile(ref: string, name: string): Promise<Skin> {
  const skin = known(ref);
  if (!(SKIN_ASSET_EXT as readonly string[]).includes(extname(name).toLowerCase()) || !skinFileNames(skin.slug).has(name)) {
    throw new Error(`The theme has no picture or font named "${name}".`);
  }
  const style = join(skinDir(skin.slug), SKIN_STYLE_FILE);
  if (skin.style && existsSync(style) && styleFiles(readFileSync(style, "utf-8")).includes(name)) {
    throw new Error(`The theme's stylesheet still uses ${name}; change the stylesheet first.`);
  }
  await moveToTrash(join(skinDir(skin.slug), name), `skin_file:${skin.slug}`);
  return stamped(skin, {});
}
