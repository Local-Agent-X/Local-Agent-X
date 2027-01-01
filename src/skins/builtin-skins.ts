/**
 * The themes that ship with the app: one folder each under
 * `public/builtin-skins/<slug>/`, a `skin.json` beside its files, read with
 * the same checks as a user's skin (skin-store.ts normalizeSkin). They are
 * part of the app, so an update can change or drop one, and nothing here
 * writes to them: to change one the user (or the agent) gets a copy in their
 * own library, which is theirs from then on.
 *
 * A built-in slug starts with `lax-`, which no user skin's slug can
 * (skin-store.ts skinSlug), so the two never answer to the same slug.
 *
 * A built-in skin may name a `season`: the days of the year the app turns it
 * on by itself, once (seasonal-skin.ts).
 *
 * A built-in skin may be `retired`: only an install that has had it on still
 * has it, to turn on or copy; to every other install it does not exist.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { platformRoot } from "../platform-root.js";
import { loadSettings } from "../settings.js";
import { BUILTIN_SKIN_PREFIX, findSkin, listSkins, normalizeSkin, saveSkin, type Skin } from "./skin-store.js";
import { addSkinSound, setSkinBackground, setSkinEffectCode } from "./skin-files.js";

/** The days a seasonal skin is on by itself: from `from` up to, not including, `until`; each "MM-DD". */
export interface SkinSeason { from: string; until: string }
export type BuiltinSkin = Skin & { builtin: true; season?: SkinSeason };

export const builtinSkinsDir = (): string => join(platformRoot(), "public", "builtin-skins");

const MONTH_DAY = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

function seasonOf(raw: unknown): SkinSeason | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { from, until } = raw as Record<string, unknown>;
  return typeof from === "string" && typeof until === "string" && MONTH_DAY.test(from) && MONTH_DAY.test(until) && from !== until
    ? { from, until } : undefined;
}

/** Whether this install has had a skin: it is on now, or a season turned it on
 *  (or found it on) before. `seasonalSkin` is that record and holds the latest
 *  season only, so a new seasonal skin has to keep the earlier one on record. */
function hasHad(slug: string): boolean {
  const settings = loadSettings() as Record<string, unknown>;
  const season = (settings.seasonalSkin as { season?: unknown } | null | undefined)?.season;
  return settings.skin === slug || (typeof season === "string" && season.startsWith(`${slug}@`));
}

function readBuiltin(slug: string): BuiltinSkin | null {
  if (!slug.startsWith(BUILTIN_SKIN_PREFIX)) return null;
  try {
    const raw = JSON.parse(readFileSync(join(builtinSkinsDir(), slug, "skin.json"), "utf-8")) as Record<string, unknown>;
    if (raw.retired === true && !hasHad(slug)) return null;
    const skin = normalizeSkin(raw, slug);
    return skin ? { ...skin, builtin: true, season: seasonOf(raw.season) } : null;
  } catch { return null; }
}

/** Every theme shipped with the app that this install has, by name. */
export function listBuiltinSkins(): BuiltinSkin[] {
  if (!existsSync(builtinSkinsDir())) return [];
  return readdirSync(builtinSkinsDir())
    .map(readBuiltin)
    .filter((s): s is BuiltinSkin => !!s)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Everything that can be turned on: the user's own skins, then the built-in ones. */
export function listAllSkins(): Array<Skin | BuiltinSkin> {
  return [...listSkins(), ...listBuiltinSkins()];
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A built-in skin by slug or by name, ignoring case. */
export function findBuiltinSkin(ref: string): BuiltinSkin | null {
  if (!ref.trim()) return null;
  return listBuiltinSkins().find((s) => same(s.slug, ref) || same(s.name, ref)) ?? null;
}

/** A skin that can be turned on, by slug or name: the user's own first, so
 *  their "Christmas" is the one their words mean once they have one. */
export function findAnySkin(ref: string): Skin | BuiltinSkin | null {
  return findSkin(ref) ?? findBuiltinSkin(ref);
}

export const isBuiltinSkin = (skin: Skin | BuiltinSkin): skin is BuiltinSkin => (skin as BuiltinSkin).builtin === true;

/**
 * The user's own copy of a built-in skin, with its files, under `as` or the
 * same name (numbered when they already have one of that name). This is how a
 * built-in one gets changed: the copy is edited, the shipped one stays as the
 * app made it.
 */
export async function copyBuiltinSkin(ref: string, as?: string): Promise<Skin> {
  const builtin = findBuiltinSkin(ref);
  if (!builtin) throw new Error(`No built-in theme "${ref}".`);
  const wanted = as?.trim() || builtin.name;
  let name = wanted;
  // By name or by folder: either would make the save below change that theme instead.
  for (let i = 2; findSkin(name); i++) name = `${wanted} ${i}`;
  const { colors, fit, opacity, blur, dim, graphic, effect } = builtin;
  // The custom moving layer needs its code in place first, so it is set after the files.
  let copy = saveSkin({ name, colors, fit, opacity, blur, dim, graphic, effect: effect && effect.kind !== "custom" ? effect : null });
  const from = join(builtinSkinsDir(), builtin.slug);
  if (builtin.background) copy = await setSkinBackground(copy.slug, { name: builtin.background, data: readFileSync(join(from, builtin.background)) });
  if (builtin.phoneBackground) copy = await setSkinBackground(copy.slug, { name: builtin.phoneBackground, data: readFileSync(join(from, builtin.phoneBackground)) }, "phone");
  for (const sound of builtin.sounds ?? []) copy = addSkinSound(copy.slug, { name: sound, data: readFileSync(join(from, sound)) });
  if (builtin.code) {
    copy = setSkinEffectCode(copy.slug, readFileSync(join(from, builtin.code), "utf-8"));
    if (effect) copy = saveSkin({ effect }, copy.slug);
  }
  return copy;
}
