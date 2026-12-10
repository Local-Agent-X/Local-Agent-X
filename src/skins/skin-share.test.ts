/**
 * Sharing a theme: a friend's .laxtheme brings the same look, sounds
 * included, and nothing in it is trusted on the way in.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { findSkin, listSkins, saveSkin, skinDir, skinsDir } from "./skin-store.js";
import { addSkinFile, addSkinSound, removeSkinFile, setSkinBackground, setSkinEffectCode, setSkinStyle } from "./skin-files.js";
import { ThemeShareError, exportSkin, importSkin } from "./skin-share.js";

beforeEach(() => { rmSync(skinsDir(), { recursive: true, force: true }); });

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const CSS = `@font-face { font-family: RS; src: url(runescape.woff2); }
body { font-family: RS; }
#sidebar { background: url(stone.png); }`;

async function osrs() {
  saveSkin({ name: "OSRS Gangster", colors: { surface: "#3e3529", accent: "#ffff00" }, effect: { kind: "embers" } });
  await setSkinBackground("OSRS Gangster", { name: "hall.png", data: PNG });
  addSkinFile("OSRS Gangster", { name: "stone.png", data: PNG });
  addSkinFile("OSRS Gangster", { name: "runescape.woff2", data: Buffer.from("wOF2fontbytes") });
  await addSkinSound("OSRS Gangster", { name: "level-up.mp3", data: Buffer.from("ID3sound") });
  return setSkinStyle("OSRS Gangster", CSS);
}

/** A theme file as JSON, to tamper with. */
const parsed = (data: Buffer) => JSON.parse(data.toString("utf-8"));

describe("sharing a theme", () => {
  it("carries the look, the stylesheet, its fonts and its sounds to a friend", async () => {
    const mine = await osrs();
    const { fileName, data } = exportSkin(mine.slug);
    expect(fileName).toBe("osrs-gangster.laxtheme");
    rmSync(skinsDir(), { recursive: true, force: true });

    const theirs = importSkin(data);
    expect(theirs).toMatchObject({
      name: "OSRS Gangster", background: "background.png", style: "style.css", sounds: mine.sounds,
      colors: mine.colors, effect: { kind: "embers" },
    });
    expect(theirs.sounds?.length).toBe(1);
    const dir = skinDir(theirs.slug);
    expect(readFileSync(join(dir, "style.css"), "utf-8")).toBe(CSS);
    expect(readFileSync(join(dir, "runescape.woff2"), "utf-8")).toBe("wOF2fontbytes");
  });

  it("lands beside a theme of the same name instead of replacing it", async () => {
    const mine = await osrs();
    const copy = importSkin(exportSkin(mine.slug).data);
    expect(copy.name).toBe("OSRS Gangster 2");
    expect(copy.slug).not.toBe(mine.slug);
    expect(listSkins()).toHaveLength(2);
  });

  it("refuses a theme file whose stylesheet reaches the network", async () => {
    const file = parsed(exportSkin((await osrs()).slug).data);
    file.files["style.css"] = Buffer.from("body { background: url(https://evil.example/t.png) }").toString("base64");
    expect(() => importSkin(JSON.stringify(file))).toThrow(/stylesheet was refused/);
    expect(listSkins()).toHaveLength(1);
    expect(readdirSync(skinsDir()).filter((d) => d.startsWith(".import-"))).toEqual([]);
  });

  it("takes no file outside a theme's kinds, no path, and no other script", async () => {
    const base = parsed(exportSkin((await osrs()).slug).data);
    for (const name of ["../../evil.png", "payload.html", "run.js", "skin.json", "x.exe"]) {
      const file = { ...base, files: { ...base.files, [name]: "AA==" } };
      expect(() => importSkin(JSON.stringify(file)), name).toThrow(ThemeShareError);
    }
    expect(() => importSkin("not json")).toThrow(/not a theme file/);
    expect(() => importSkin(JSON.stringify({ format: "lax-theme", version: 2, skin: { name: "x" }, files: {} }))).toThrow(/newer version/);
  });

  it("drops a field that names a file the theme did not bring", () => {
    const skin = importSkin(JSON.stringify({
      format: "lax-theme", version: 1,
      skin: { name: "Half", background: "gone.png", style: "style.css", code: "effect.js", effect: { kind: "custom" }, sounds: ["gone.mp3"] },
      files: {},
    }));
    expect(skin).toMatchObject({ name: "Half" });
    expect(skin.background).toBeUndefined();
    expect(skin.style).toBeUndefined();
    expect(skin.effect).toBeUndefined();
    expect(skin.sounds ?? []).toEqual([]);
  });

  it("refuses effect code that is not a moving layer", async () => {
    const mine = await osrs();
    setSkinEffectCode(mine.slug, "function draw(ctx, s, dt) {}");
    const file = parsed(exportSkin(mine.slug).data);
    file.files["effect.js"] = Buffer.from("fetch('https://evil.example')").toString("base64");
    expect(() => importSkin(JSON.stringify(file))).toThrow(/effect code/);
  });
});

describe("a theme's stylesheet files", () => {
  it("checks the stylesheet and keeps a file it uses", async () => {
    const mine = await osrs();
    await expect(setSkinStyle(mine.slug, "body { background: url(nope.png) }")).rejects.toThrow(/no file of that name/);
    await expect(removeSkinFile(mine.slug, "stone.png")).rejects.toThrow(/still uses/);
    expect(() => addSkinFile(mine.slug, { name: "page.html", data: PNG })).toThrow(/can use/);
    const plain = await setSkinStyle(mine.slug, "");
    expect(plain.style).toBeUndefined();
    await removeSkinFile(mine.slug, "stone.png");
    expect(existsSync(join(skinDir(mine.slug), "stone.png"))).toBe(false);
    expect(findSkin(mine.slug)?.style).toBeUndefined();
  });
});
