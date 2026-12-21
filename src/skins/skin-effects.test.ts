/**
 * The seam between the server and the window: the effects a skin may name
 * (skin-store.ts) are exactly the ones the page can draw, and a skin's own
 * code only ever reaches the sandboxed frame.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { SKIN_BUILTIN_EFFECTS } from "./skin-store.js";
import { PREFERENCE_SETTINGS } from "../settings-schema.preferences.js";

const page = (file: string) => readFileSync(join(process.cwd(), "public", file), "utf-8");
const registered = (file: string) => [...page(file).matchAll(/fx\.register\('([a-z-]+)'/g)].map((m) => m[1]);

describe("skin effects", () => {
  it("the page registers every effect the server accepts, and no other", () => {
    const drawn = [...registered("js/skin-effects-builtin.js"), ...registered("js/phrase-rain.js")];
    expect(drawn.sort()).toEqual([...SKIN_BUILTIN_EFFECTS].sort());
  });

  it("the page loads the effect host before the effects, and the skin layer after them", () => {
    const html = page("app.html");
    const at = (name: string) => html.indexOf(`/js/${name}.js`);
    for (const name of ["shared-theme", "skin-effects", "skin-effects-builtin", "phrase-rain", "skin-effect-frame", "skin"]) expect(at(name), name).toBeGreaterThan(0);
    expect(at("shared-theme")).toBeLessThan(at("skin-effects"));
    expect(at("skin-effects")).toBeLessThan(at("skin-effects-builtin"));
    expect(at("skin-effects")).toBeLessThan(at("phrase-rain"));
    expect(at("skin-effect-frame")).toBeLessThan(at("skin"));
  });

  it("a skin's own code runs only in a frame with no origin and no network", () => {
    const frame = page("js/skin-effect-frame.js");
    expect(frame).toMatch(/setAttribute\('sandbox', 'allow-scripts'\)/);
    expect(frame).not.toMatch(/setAttribute\('sandbox', '[^']*allow-same-origin/);
    expect(frame).toMatch(/default-src \\'none\\'/);
    // Nothing else on the page evaluates it.
    for (const file of ["js/skin.js", "js/skin-effects.js", "js/settings-skins.js"]) {
      expect(page(file), file).not.toMatch(/\beval\(|new Function\(|createElement\('script'\)/);
    }
  });

  it("the panels go see-through without making the colors themselves transparent", () => {
    // The desktop title bar and the phone's status bar are painted from
    // --surface and --bg (shared-theme.js); the skin layer writes them as hex.
    const skin = page("js/skin.js");
    expect(skin).toMatch(/v\['--bg'\] = '#' \+ bg; v\['--surface'\] = '#' \+ surface/);
    expect(page("css/app.css")).toMatch(/color-mix\(in srgb, var\(--surface\) var\(--panel-solid,82%\), transparent\)/);
  });

  it("the app's own graphic can be turned off, and a skin's background hides it unless the skin asks for it", () => {
    expect(page("css/app.css")).toMatch(/body\.no-hero #chat-bg\{display:none\}/);
    const skin = page("js/skin.js");
    expect(skin).toMatch(/return typeof skin\.graphic === 'boolean' \? skin\.graphic : !skin\.background;/);
    expect(skin).toMatch(/classList\.toggle\('no-hero', !showsGraphic\(skin\)\)/);
  });

  it("the active skin is its own setting, so the appearance default can never reset it", () => {
    const skin = PREFERENCE_SETTINGS.find((s) => s.field === "skin")!;
    expect(skin).toMatchObject({ owner: "agent", broadcast: true });
    expect(skin.validate.safeParse("winter-lodge").success).toBe(true);
    expect(skin.validate.safeParse("").success).toBe(true);
    expect(skin.validate.safeParse("../x").success).toBe(false);
    const palette = PREFERENCE_SETTINGS.find((s) => s.field === "palette")!;
    expect(palette.validate.safeParse("winter-lodge").success).toBe(false);
  });
  it("a theme gets the chat's exact token counts, not only the whole-percent fill", () => {
    // context_status carries usedTokens and maxTokens; percentage is a whole
    // number, so on a ~948K window one percent is ~9.5K tokens and a step of
    // 2K would never show in context alone.
    const win: Record<string, any> = {
      innerWidth: 1280, innerHeight: 800,
      lastContextStatus: { percentage: 12, usedTokens: 113_760, maxTokens: 948_000 },
      addEventListener: () => {},
    };
    const doc = {
      documentElement: { getAttribute: () => "dark" },
      querySelector: () => null, addEventListener: () => {}, readyState: "loading",
    };
    runInNewContext(page("js/skin-effects.js"), {
      window: win, document: doc, performance: { now: () => 1000 },
      getComputedStyle: () => ({ getPropertyValue: () => "" }), localStorage: { getItem: () => null },
      matchMedia: () => ({ matches: false }), setTimeout: () => 0,
    });
    expect(win.laxEffects.frameState()).toMatchObject({ context: 0.12, tokens: 113_760, maxTokens: 948_000 });
    win.lastContextStatus = null;
    win.laxEffects.setSkinEffect(null); // forces the next read
    expect(win.laxEffects.frameState()).toMatchObject({ context: 0, tokens: 0, maxTokens: 0 });
  });

  it("tokensTotal counts the whole app's rounds and only ever goes up", () => {
    const win: Record<string, any> = { innerWidth: 1280, innerHeight: 800, lastContextStatus: null, addEventListener: () => {} };
    const doc = { documentElement: { getAttribute: () => "dark" }, querySelector: () => null, addEventListener: () => {}, readyState: "loading" };
    runInNewContext(page("js/skin-effects.js"), {
      window: win, document: doc, performance: { now: () => 1000 },
      getComputedStyle: () => ({ getPropertyValue: () => "" }), localStorage: { getItem: () => null },
      matchMedia: () => ({ matches: false }), setTimeout: () => 0,
    });
    const fx = win.laxEffects;
    fx.noteAppTokens(50_000, 111); // on connect: the base, not a drop
    expect(fx.frameState().tokensTotal).toBe(0);
    fx.noteAppTokens(52_000, 111); // a round in some chat, open or not
    fx.noteAppTokens(52_600, 111);
    expect(fx.frameState().tokensTotal).toBe(2_600);
    fx.noteAppTokens(52_600, 111); // a reconnect to the same server: nothing new
    fx.noteAppTokens(900, 222); // the server restarted: all 900 are new
    fx.noteAppTokens(1_000, 222);
    expect(fx.frameState().tokensTotal).toBe(3_600);
    fx.noteAppTokens(undefined, 222);
    fx.noteAppTokens(5, undefined);
    expect(fx.frameState().tokensTotal).toBe(3_600);
  });
});
