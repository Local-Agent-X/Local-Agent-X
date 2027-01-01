/**
 * The themes that ship with the app: each one passes the same checks as a
 * user's, its files are in the app, and changing one never writes to it; the
 * user gets their own copy.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { setSetting } from "../settings.js";
import { BUILTIN_SKIN_PREFIX, findSkin, listSkins, saveSkin, skinDir, skinSlug, skinsDir } from "./skin-store.js";
import { builtinSkinsDir, copyBuiltinSkin, findAnySkin, findBuiltinSkin, isBuiltinSkin, listAllSkins, listBuiltinSkins } from "./builtin-skins.js";
import { SKIN_BACKGROUND_EXT } from "./skin-files.js";

/** An install that was running in December 2026, when the Christmas theme turned itself on. */
const HAD_CHRISTMAS = { season: "lax-christmas@2026", status: "done", previous: "", noticed: true };

beforeEach(() => {
  rmSync(skinsDir(), { recursive: true, force: true });
  setSetting("skin", "");
  setSetting("seasonalSkin", HAD_CHRISTMAS);
});

describe("built-in skins", () => {
  it("every shipped theme reads clean, and its files are in the app and small", () => {
    const shipped = listBuiltinSkins();
    expect(shipped.map((s) => s.slug)).toContain("lax-christmas");
    for (const s of shipped) {
      expect(s.slug.startsWith(BUILTIN_SKIN_PREFIX), s.slug).toBe(true);
      expect(s.builtin).toBe(true);
      // The shipped file says what the checks keep: nothing was dropped or moved.
      const raw = JSON.parse(readFileSync(join(builtinSkinsDir(), s.slug, "skin.json"), "utf-8"));
      expect(s).toMatchObject({ name: raw.name, colors: raw.colors, opacity: raw.opacity, dim: raw.dim, effect: raw.effect });
      for (const file of [s.background, s.code]) {
        if (!file) continue;
        const path = join(builtinSkinsDir(), s.slug, file);
        expect(existsSync(path), path).toBe(true);
        // Every install and every update carries it.
        expect(statSync(path).size).toBeLessThan(600_000);
      }
      if (s.background) expect(SKIN_BACKGROUND_EXT.some((ext) => s.background!.endsWith(ext))).toBe(true);
    }
  });

  it("the Christmas theme is retired: a new install has no trace of it, by list, slug, name or copy", async () => {
    setSetting("seasonalSkin", undefined);
    expect(listAllSkins().map((s) => s.slug)).not.toContain("lax-christmas");
    expect(findAnySkin("lax-christmas")).toBeNull();
    expect(findAnySkin("Christmas")).toBeNull();
    await expect(copyBuiltinSkin("lax-christmas")).rejects.toThrow(/No built-in theme/);
  });

  it("an install that had the Christmas theme keeps it, on or off, and it no longer has a season", () => {
    expect(findBuiltinSkin("lax-christmas")).toMatchObject({ name: "Christmas", background: "background.webp", effect: { kind: "snow" } });
    expect(findBuiltinSkin("lax-christmas")!.season).toBeUndefined();
    // Picked by hand before any December: being on is enough.
    setSetting("seasonalSkin", undefined);
    setSetting("skin", "lax-christmas");
    expect(listAllSkins().map((s) => s.slug)).toContain("lax-christmas");
  });

  it("a user's theme can never take a built-in slug, and theirs is the one their words mean", () => {
    expect(skinSlug("LAX Christmas")).toBe("my-lax-christmas");
    expect(findAnySkin("christmas")).toMatchObject({ slug: "lax-christmas" });
    const own = saveSkin({ name: "Christmas" });
    expect(own.slug).toBe("christmas");
    expect(findAnySkin("Christmas")).toMatchObject({ slug: "christmas" });
    expect(findAnySkin("lax-christmas")).toMatchObject({ builtin: true });
    expect(listAllSkins().map((s) => s.slug)).toEqual(expect.arrayContaining(["christmas", "lax-christmas"]));
  });

  it("copies a built-in theme into the user's library with its picture, leaving the shipped one alone", async () => {
    const before = readFileSync(join(builtinSkinsDir(), "lax-christmas", "skin.json"), "utf-8");
    const copy = await copyBuiltinSkin("lax-christmas");
    expect(copy).toMatchObject({ name: "Christmas", slug: "christmas", background: "background.webp", graphic: false, effect: { kind: "snow" } });
    expect(isBuiltinSkin(copy)).toBe(false);
    expect(statSync(join(skinDir("christmas"), "background.webp")).size).toBe(statSync(join(builtinSkinsDir(), "lax-christmas", "background.webp")).size);
    // A second copy is its own theme, not a change to the first.
    expect((await copyBuiltinSkin("lax-christmas")).name).toBe("Christmas 2");
    expect(listSkins().map((s) => s.name)).toEqual(["Christmas", "Christmas 2"]);
    expect(findSkin("christmas")?.opacity).toBe(copy.opacity);
    expect(readFileSync(join(builtinSkinsDir(), "lax-christmas", "skin.json"), "utf-8")).toBe(before);
    await expect(copyBuiltinSkin("nope")).rejects.toThrow(/No built-in theme/);
  });
});
