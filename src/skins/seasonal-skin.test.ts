/**
 * A seasonal theme turns itself on once, remembers what the user had, and
 * gives it back when the season ends. It never overrides a theme the user
 * made, and never comes back after they switch it off.
 */
import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { loadSettings, setSetting } from "../settings.js";
import { saveSkin, skinsDir } from "./skin-store.js";
import {
  answerSeasonalNotice, decideSeasonal, pendingSeasonalNotice, runSeasonalSkin, seasonYear, type SeasonalFacts, type SeasonalState,
} from "./seasonal-skin.js";

const XMAS = { slug: "lax-christmas", season: { from: "12-01", until: "01-02" } };
const day = (iso: string) => new Date(`${iso}T12:00:00`);
const facts = (over: Partial<SeasonalFacts>): SeasonalFacts => ({
  now: day("2026-12-10"), active: "", activeIsOwn: false, state: null, builtins: [XMAS], exists: () => true, ...over,
});
const on = (previous = ""): SeasonalState => ({ season: "lax-christmas@2026", status: "on", previous, noticed: false });

describe("the season's days", () => {
  it("run from the first day up to, not including, the last, over the new year", () => {
    expect(seasonYear(XMAS.season, day("2026-11-30"))).toBeNull();
    expect(seasonYear(XMAS.season, day("2026-12-01"))).toBe(2026);
    expect(seasonYear(XMAS.season, day("2026-12-31"))).toBe(2026);
    expect(seasonYear(XMAS.season, day("2027-01-01"))).toBe(2026);
    expect(seasonYear(XMAS.season, day("2027-01-02"))).toBeNull();
    expect(seasonYear({ from: "03-01", until: "03-20" }, day("2026-03-19"))).toBe(2026);
    expect(seasonYear({ from: "03-01", until: "03-20" }, day("2026-03-20"))).toBeNull();
  });
});

describe("what a season does", () => {
  it("turns the theme on once, remembering the look that was on", () => {
    expect(decideSeasonal(facts({}))).toEqual({ skin: "lax-christmas", state: on("") });
    expect(decideSeasonal(facts({ now: day("2026-11-30") }))).toBeNull();
  });

  it("leaves a theme the user made alone, for the whole season", () => {
    const skipped = decideSeasonal(facts({ active: "beach", activeIsOwn: true }))!;
    expect(skipped.skin).toBeUndefined();
    expect(skipped.state).toMatchObject({ status: "done" });
    // Turning their own theme off later does not bring the seasonal one in.
    expect(decideSeasonal(facts({ state: skipped.state }))).toBeNull();
  });

  it("does nothing more once it has acted: not after a restart, not after it is switched off", () => {
    expect(decideSeasonal(facts({ active: "lax-christmas", state: on() }))).toBeNull();
    expect(decideSeasonal(facts({ active: "", state: on() }))).toBeNull();
    expect(decideSeasonal(facts({ active: "", state: { ...on(), status: "done" } }))).toBeNull();
  });

  it("does not take over a seasonal theme the user had already picked", () => {
    const d = decideSeasonal(facts({ active: "lax-christmas" }))!;
    expect(d).toEqual({ state: { season: "lax-christmas@2026", status: "done", previous: "", noticed: true } });
    // So the end of the season leaves it on.
    expect(decideSeasonal(facts({ now: day("2027-01-05"), active: "lax-christmas", state: d.state }))).toBeNull();
  });

  it("gives back what was on when the season ends, unless the user moved on", () => {
    const after = day("2027-01-02");
    expect(decideSeasonal(facts({ now: after, active: "lax-christmas", state: on("") }))).toMatchObject({ skin: "", state: { status: "done" } });
    expect(decideSeasonal(facts({ now: after, active: "lax-christmas", state: on("lax-other") }))).toMatchObject({ skin: "lax-other" });
    expect(decideSeasonal(facts({ now: after, active: "lax-christmas", state: on("gone"), exists: () => false }))).toMatchObject({ skin: "" });
    const moved = decideSeasonal(facts({ now: after, active: "beach", activeIsOwn: true, state: on("") }))!;
    expect(moved.skin).toBeUndefined();
    expect(moved.state.status).toBe("done");
  });

  it("goes back when the theme is dropped from the app mid-season", () => {
    expect(decideSeasonal(facts({ builtins: [], active: "lax-christmas", state: on("") }))).toMatchObject({ skin: "" });
  });

  it("comes round again the next year", () => {
    const ended: SeasonalState = { ...on(), status: "done", noticed: true };
    expect(decideSeasonal(facts({ now: day("2027-12-01"), state: ended }))).toMatchObject({ skin: "lax-christmas", state: { season: "lax-christmas@2027", status: "on", noticed: false } });
  });
});

describe("on a real install", () => {
  const setting = (key: string) => (loadSettings() as Record<string, unknown>)[key];
  beforeEach(() => {
    rmSync(skinsDir(), { recursive: true, force: true });
    setSetting("skin", "");
    setSetting("seasonalSkin", undefined);
  });

  it("turns the shipped Christmas theme on in December and tells the user once", async () => {
    expect(await runSeasonalSkin(day("2026-11-30"))).toBe(false);
    expect(await runSeasonalSkin(day("2026-12-01"))).toBe(true);
    expect(setting("skin")).toBe("lax-christmas");
    expect(pendingSeasonalNotice()).toEqual({ slug: "lax-christmas", name: "Christmas" });
    expect(await runSeasonalSkin(day("2026-12-02"))).toBe(false);
    await answerSeasonalNotice(true);
    expect(pendingSeasonalNotice()).toBeNull();
    expect(setting("skin")).toBe("lax-christmas");
    expect(await runSeasonalSkin(day("2027-01-02"))).toBe(true);
    expect(setting("skin")).toBe("");
  });

  it("switching back restores what was on, and the season leaves it there", async () => {
    await runSeasonalSkin(day("2026-12-05"));
    await answerSeasonalNotice(false);
    expect(setting("skin")).toBe("");
    expect(pendingSeasonalNotice()).toBeNull();
    expect(await runSeasonalSkin(day("2026-12-06"))).toBe(false);
    expect(setting("skin")).toBe("");
  });

  it("never replaces a theme the user made", async () => {
    saveSkin({ name: "Beach" });
    setSetting("skin", "beach");
    expect(await runSeasonalSkin(day("2026-12-05"))).toBe(true);
    expect(setting("skin")).toBe("beach");
    expect(pendingSeasonalNotice()).toBeNull();
  });
});
