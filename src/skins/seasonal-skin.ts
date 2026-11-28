/**
 * A seasonal theme turns itself on, once. A built-in skin with a `season`
 * (builtin-skins.ts) is switched on the first time the app runs inside those
 * days, the look the user had is remembered, and when the season is over they
 * get it back. The user is told once, with a way straight back.
 *
 * It never overrides a choice: someone with a theme of their own on keeps it,
 * and whoever switches the seasonal one off is not switched back on, by a
 * restart or by an update. One season is acted on once, whatever happens next.
 *
 * What was done is the `seasonalSkin` entry in settings.json; `decideSeasonal`
 * is the whole rule, a pure function of the date, that entry and what is on.
 */
import { createLogger } from "../logger.js";
import { applySettings } from "../settings-apply.js";
import { loadSettings } from "../settings.js";
import { findAnySkin, isBuiltinSkin, listBuiltinSkins, type BuiltinSkin, type SkinSeason } from "./builtin-skins.js";

const logger = createLogger("skins.seasonal");

export interface SeasonalState {
  /** The season acted on: `<slug>@<the year it began>`. */
  season: string;
  /** "on": the app turned the skin on and will turn it back off. "done": nothing more happens this season. */
  status: "on" | "done";
  /** The skin that was on before ("" for the built-in look). */
  previous: string;
  /** The user has answered the one-time notice. */
  noticed: boolean;
}

export interface SeasonalFacts {
  now: Date;
  /** The `skin` setting. */
  active: string;
  /** Whether `active` is a theme the user made. */
  activeIsOwn: boolean;
  state: SeasonalState | null;
  builtins: ReadonlyArray<Pick<BuiltinSkin, "slug" | "season">>;
  /** Whether a slug can still be turned on. */
  exists: (slug: string) => boolean;
}

export interface SeasonalChange { skin?: string; state: SeasonalState }

const monthDay = (d: Date): string => `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The year the season `now` falls in began, or null outside it. A season may
 *  run over the new year (12-01 to 01-02). */
export function seasonYear(season: SkinSeason, now: Date): number | null {
  const md = monthDay(now);
  if (season.from < season.until) return md >= season.from && md < season.until ? now.getFullYear() : null;
  if (md >= season.from) return now.getFullYear();
  return md < season.until ? now.getFullYear() - 1 : null;
}

const slugOf = (season: string): string => season.slice(0, season.lastIndexOf("@"));

/** What to change now, or null when nothing is due. */
export function decideSeasonal(f: SeasonalFacts): SeasonalChange | null {
  const current = f.builtins
    .map((s) => ({ slug: s.slug, year: s.season ? seasonYear(s.season, f.now) : null }))
    .find((s) => s.year !== null);
  const id = current ? `${current.slug}@${current.year}` : "";
  const state = f.state;
  // A season the app turned on has ended (or its theme left the app): back to
  // what was on before, unless the user has since chosen something else.
  if (state?.status === "on" && state.season !== id) {
    const stillOn = f.active === slugOf(state.season);
    const ended: SeasonalState = { ...state, status: "done", noticed: true };
    if (!current) return stillOn ? { skin: f.exists(state.previous) ? state.previous : "", state: ended } : { state: ended };
  }
  if (!current || state?.season === id) return null;
  const settled: SeasonalState = { season: id, status: "done", previous: "", noticed: true };
  // Their own theme stays, and so does a seasonal one they had already picked.
  if (f.activeIsOwn || f.active === current.slug) return { state: settled };
  const previous = state?.status === "on" && f.active === slugOf(state.season) ? state.previous : f.active;
  return { skin: current.slug, state: { season: id, status: "on", previous, noticed: false } };
}

const asState = (raw: unknown): SeasonalState | null => {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.season !== "string" || (r.status !== "on" && r.status !== "done")) return null;
  return { season: r.season, status: r.status, previous: typeof r.previous === "string" ? r.previous : "", noticed: r.noticed === true };
};

function read(): { active: string; state: SeasonalState | null } {
  const settings = loadSettings();
  return { active: typeof settings.skin === "string" ? settings.skin : "", state: asState(settings.seasonalSkin) };
}

/** Apply what is due for `now`. True when something changed. */
export async function runSeasonalSkin(now = new Date()): Promise<boolean> {
  const { active, state } = read();
  const on = active ? findAnySkin(active) : null;
  const change = decideSeasonal({
    now, active, state,
    activeIsOwn: !!on && on.slug === active && !isBuiltinSkin(on),
    builtins: listBuiltinSkins(),
    exists: (slug) => slug === "" || findAnySkin(slug)?.slug === slug,
  });
  if (!change) return false;
  await applySettings({ ...(change.skin === undefined ? {} : { skin: change.skin }), seasonalSkin: change.state });
  if (change.skin !== undefined) logger.info(`[skins] season ${change.state.season}: the window's theme is now "${change.skin || "the built-in look"}"`);
  return true;
}

/** The seasonal theme the user has not been told about yet, while it is still on. */
export function pendingSeasonalNotice(): { slug: string; name: string } | null {
  const { active, state } = read();
  if (state?.status !== "on" || state.noticed || active !== slugOf(state.season)) return null;
  const skin = findAnySkin(active);
  return skin ? { slug: skin.slug, name: skin.name } : null;
}

/** The user's answer to the notice: keep the seasonal theme until its season
 *  ends, or go back now to what they had (and stay there). */
export async function answerSeasonalNotice(keep: boolean): Promise<void> {
  const { active, state } = read();
  if (state?.status !== "on") return;
  if (keep) { await applySettings({ seasonalSkin: { ...state, noticed: true } }); return; }
  const back = state.previous === "" || findAnySkin(state.previous)?.slug === state.previous ? state.previous : "";
  await applySettings({
    ...(active === slugOf(state.season) ? { skin: back } : {}),
    seasonalSkin: { ...state, status: "done", noticed: true },
  });
}

const CHECK_EVERY_MS = 60 * 60 * 1000;

/** Check now and every hour, so an app left running crosses into and out of
 *  a season without a restart. Returns the stop function. */
export function startSeasonalSkin(): () => void {
  const tick = () => { runSeasonalSkin().catch((e) => logger.warn(`[skins] seasonal check failed: ${(e as Error).message}`)); };
  tick();
  const timer = setInterval(tick, CHECK_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
