/**
 * Sharing a theme: one `.laxtheme` file that carries a skin and every file in
 * its folder (pictures, video, fonts, sounds, the stylesheet, effect code),
 * so a friend imports it and has the same look, sounds included.
 *
 * The file is JSON: { format: "lax-theme", version: 1, skin, files: { name: base64 } }.
 * An import is someone else's data, so nothing in it is trusted: each file is
 * taken only by a plain name with a known extension and size, the stylesheet
 * passes checkSkinStyle (skin-style.ts) and the effect and overlay code the
 * same check as code the agent writes, and the skin's fields go through normalizeSkin. It
 * lands in a new folder under a name of its own, so it never replaces a theme
 * the user has. Effect and overlay code run only in the sandboxed frame, as always.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { writeValidatedFile } from "../security/layer/index.js";
import { findSkin, listSkins, normalizeSkin, skinDir, skinSlug, skinsDir, writeSkin, type Skin } from "./skin-store.js";
import { MAX_SKIN_FILE_BYTES, MAX_SKIN_SOUND_BYTES, SKIN_BACKGROUND_EXT, SKIN_CODE_FILE, SKIN_SCRIPT_FILES, SKIN_SOUND_EXT, drawCodeProblem } from "./skin-files.js";
import { SKIN_ASSET_EXT, SKIN_STYLE_FILE, checkSkinStyle } from "./skin-style.js";

export const THEME_FILE_EXT = ".laxtheme";
const FORMAT = "lax-theme";
/** Every file a theme carries, together. */
export const MAX_THEME_BYTES = 60_000_000;
const MAX_THEME_FILES = 60;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

const SHAREABLE_EXT = new Set<string>([...SKIN_BACKGROUND_EXT, ...SKIN_ASSET_EXT, ...SKIN_SOUND_EXT, ".js", ".css"]);

export class ThemeShareError extends Error {}

/** A sound and nothing else (a .webm can also be a background video). */
const isSoundOnly = (name: string): boolean => {
  const ext = extname(name).toLowerCase();
  return (SKIN_SOUND_EXT as readonly string[]).includes(ext) && !(SKIN_BACKGROUND_EXT as readonly string[]).includes(ext);
};

/** Whether a file of a skin's folder travels with it. */
function shareable(name: string): boolean {
  if (!FILE_NAME.test(name) || name.includes("..")) return false;
  const ext = extname(name).toLowerCase();
  if (ext === ".js") return SKIN_SCRIPT_FILES.includes(name);
  if (ext === ".css") return name === SKIN_STYLE_FILE;
  return SHAREABLE_EXT.has(ext);
}

/** The theme as one shareable file: its name, for saving, and its bytes. */
export function exportSkin(ref: string): { fileName: string; data: Buffer; skin: Skin } {
  const skin = findSkin(ref);
  if (!skin) throw new ThemeShareError(`No saved theme "${ref}". A theme that comes with the app is already on every copy of the app.`);
  const dir = skinDir(skin.slug);
  const files: Record<string, string> = {};
  let total = 0;
  for (const name of readdirSync(dir).filter(shareable)) {
    const path = join(dir, name);
    if (!statSync(path).isFile()) continue;
    const bytes = readFileSync(path);
    total += bytes.length;
    files[name] = bytes.toString("base64");
  }
  if (total > MAX_THEME_BYTES) throw new ThemeShareError(`This theme's files come to ${Math.round(total / 1e6)} MB; a shared theme can be up to ${MAX_THEME_BYTES / 1e6} MB.`);
  const { slug: _slug, updatedAt: _at, ...fields } = skin;
  const data = Buffer.from(JSON.stringify({ format: FORMAT, version: 1, skin: fields, files }));
  return { fileName: `${skin.slug}${THEME_FILE_EXT}`, data, skin };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A name no saved theme has: "OSRS", then "OSRS 2". */
function freeName(name: string): string {
  const taken = new Set(listSkins().map((s) => s.name.toLowerCase()));
  let free = name;
  for (let i = 2; taken.has(free.toLowerCase()); i++) free = `${name.slice(0, 55)} ${i}`;
  return free;
}

function freeSlug(name: string): string {
  let slug = skinSlug(name);
  for (let i = 2; existsSync(skinDir(slug)); i++) slug = `${skinSlug(name)}-${i}`;
  return slug;
}

/** The files of a theme file, each checked; throws on the first that may not come in. */
function checkedFiles(raw: unknown): Map<string, Buffer> {
  if (!isObj(raw)) throw new ThemeShareError("The theme file has no files list.");
  const entries = Object.entries(raw);
  if (entries.length > MAX_THEME_FILES) throw new ThemeShareError(`The theme file holds ${entries.length} files; a theme can have up to ${MAX_THEME_FILES}.`);
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const [name, b64] of entries) {
    if (!shareable(name) || typeof b64 !== "string") throw new ThemeShareError(`The theme file holds "${name.slice(0, 80)}", which a theme cannot have.`);
    const bytes = Buffer.from(b64, "base64");
    if (bytes.length > MAX_SKIN_FILE_BYTES) throw new ThemeShareError(`${name} is ${Math.round(bytes.length / 1e6)} MB; a theme's files can be up to ${MAX_SKIN_FILE_BYTES / 1e6} MB each.`);
    if (isSoundOnly(name) && bytes.length > MAX_SKIN_SOUND_BYTES) throw new ThemeShareError(`The sound ${name} is over 2 MB, more than a theme's sound can be.`);
    total += bytes.length;
    files.set(name, bytes);
  }
  if (total > MAX_THEME_BYTES) throw new ThemeShareError(`The theme's files come to ${Math.round(total / 1e6)} MB; the limit is ${MAX_THEME_BYTES / 1e6} MB.`);
  for (const script of SKIN_SCRIPT_FILES) {
    const code = files.get(script)?.toString("utf-8");
    if (code !== undefined && drawCodeProblem(code)) {
      throw new ThemeShareError(script === SKIN_CODE_FILE ? "The theme's effect code is not a moving layer this app can run." : "The theme's overlay code is not an overlay this app can run.");
    }
  }
  const style = files.get(SKIN_STYLE_FILE)?.toString("utf-8");
  if (style !== undefined) {
    try { checkSkinStyle(style, new Set(files.keys())); }
    catch (e) { throw new ThemeShareError(`The theme's stylesheet was refused: ${(e as Error).message}`); }
  }
  return files;
}

/**
 * Add a shared theme to the user's own, under a name no theme of theirs has.
 * Returns the new theme; it is not turned on here.
 */
export function importSkin(data: Buffer | string): Skin {
  let parsed: unknown;
  try { parsed = JSON.parse(typeof data === "string" ? data : data.toString("utf-8")); }
  catch { throw new ThemeShareError("That is not a theme file (it is not the JSON a .laxtheme holds)."); }
  if (!isObj(parsed) || parsed.format !== FORMAT || !isObj(parsed.skin)) throw new ThemeShareError("That is not a Local Agent X theme file.");
  if (parsed.version !== 1) throw new ThemeShareError(`This theme was made by a newer version of the app (format ${String(parsed.version)}). Update, then import it again.`);
  const files = checkedFiles(parsed.files);
  const name = typeof parsed.skin.name === "string" && parsed.skin.name.trim() ? parsed.skin.name.trim().slice(0, 60) : "Shared theme";
  const finalName = freeName(name);
  const slug = freeSlug(finalName);
  // A field naming a file the theme did not bring is dropped, not left dangling.
  const has = (v: unknown) => (typeof v === "string" && files.has(v) ? v : undefined);
  const skin = normalizeSkin({
    ...parsed.skin,
    name: finalName,
    background: has(parsed.skin.background),
    phoneBackground: has(parsed.skin.phoneBackground),
    code: has(parsed.skin.code),
    style: has(parsed.skin.style),
    overlay: isObj(parsed.skin.overlay) && has(parsed.skin.overlay.code) ? parsed.skin.overlay : undefined,
    sounds: Array.isArray(parsed.skin.sounds) ? parsed.skin.sounds.filter((s) => typeof s === "string" && files.has(s)) : undefined,
    updatedAt: new Date().toISOString(),
  }, slug);
  if (!skin) throw new ThemeShareError("The theme file's settings could not be read.");
  if (skin.effect?.kind === "custom" && !skin.code) delete skin.effect;
  // Written beside the library and moved in whole, so a failed import leaves no half theme.
  mkdirSync(skinsDir(), { recursive: true });
  const staging = join(skinsDir(), `.import-${randomBytes(6).toString("hex")}`);
  mkdirSync(staging);
  try {
    for (const [file, bytes] of files) writeValidatedFile(join(staging, file), bytes);
    renameSync(staging, skinDir(slug));
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
  writeSkin(skin);
  return skin;
}
