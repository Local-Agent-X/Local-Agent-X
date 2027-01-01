/**
 * The agent builds the user a theme for the app window from chat: saves it,
 * turns it on, gives it a picture and its own moving layer, and takes it off.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { skinTool } from "./skin-tool.js";
import { workspaceRoot } from "../config.js";
import { loadSettings, setSetting } from "../settings.js";
import { findSkin, skinsDir } from "../skins/skin-store.js";

const call = (args: Record<string, unknown>) => skinTool.execute(args) as Promise<{ content: string; isError?: boolean }>;
const activeSkin = () => (loadSettings() as Record<string, unknown>).skin;

beforeEach(() => {
  rmSync(skinsDir(), { recursive: true, force: true });
  setSetting("skin", "");
  mkdirSync(join(workspaceRoot(), "skin-in"), { recursive: true });
});

describe("skin tool", () => {
  it("saves a theme from chat and turns it on", async () => {
    const saved = await call({ action: "save", name: "Christmas", colors: '{"surface":"#0d1f17","accent":"#e63946"}', opacity: 0.55, effect: { kind: "snow", reactive: true } });
    expect(saved.isError).toBeFalsy();
    expect(saved.content).toMatch(/^Saved theme: \(it is on now\)\nChristmas \(on now\)/);
    expect(saved.content).toMatch(/Moving layer: snow .*grows as context fills/);
    expect(activeSkin()).toBe("christmas");
    expect((await call({ action: "list" })).content).toMatch(/Panels: 55% solid/);
  });

  it("changes a theme without making a second, and can save without turning it on", async () => {
    await call({ action: "save", name: "Christmas", apply: false });
    expect(activeSkin()).toBe("");
    const r = await call({ action: "save", name: "christmas", blur: 8, effect: "none", apply: false });
    expect(r.content).toMatch(/^Updated theme:/);
    expect(findSkin("Christmas")).toMatchObject({ blur: 8, effect: undefined });
  });

  it("copies a picture in from the workspace and refuses what is not one", async () => {
    await call({ action: "save", name: "Beach", apply: false });
    const picture = join(workspaceRoot(), "skin-in", "sunset.png");
    writeFileSync(picture, Buffer.from("png-bytes"));
    expect((await call({ action: "set_background", name: "Beach", path: picture })).content).toMatch(/Background: background\.png, cover/);
    const script = join(workspaceRoot(), "skin-in", "run.js");
    writeFileSync(script, "x");
    const refused = await call({ action: "set_background", name: "Beach", path: script });
    expect(refused.isError).toBe(true);
    expect(refused.content).toMatch(/A background can be/);
    // With a background the app's graphic is hidden until the theme asks for it.
    expect((await call({ action: "get", name: "Beach" })).content).toMatch(/App graphic .*: hidden/);
    expect((await call({ action: "save", name: "Beach", graphic: true, apply: false })).content).toMatch(/App graphic .*: shown/);
    expect((await call({ action: "clear_background", name: "Beach" })).content).toMatch(/Background: none/);
  });

  it("gives a theme a tall phone picture beside the window's, and takes it out alone", async () => {
    await call({ action: "save", name: "Harbor", apply: false });
    const wide = join(workspaceRoot(), "skin-in", "harbor-wide.png");
    const tall = join(workspaceRoot(), "skin-in", "harbor-tall.webp");
    writeFileSync(wide, Buffer.from("png-bytes"));
    writeFileSync(tall, Buffer.from("webp-bytes"));
    // Setting the window's picture asks for the phone's at once.
    expect((await call({ action: "set_background", name: "Harbor", path: wide })).content).toMatch(/Now make this theme's phone picture/);
    expect((await call({ action: "get", name: "Harbor" })).content).toMatch(/Phone picture: none \(the paired phone crops/);
    const set = await call({ action: "set_background", name: "Harbor", path: tall, screen: "phone" });
    expect(set.content).toMatch(/^Phone picture set:/);
    expect(set.content).toMatch(/Background: background\.png/);
    expect(set.content).toMatch(/Phone picture: phone-background\.webp/);
    const video = join(workspaceRoot(), "skin-in", "harbor.mp4");
    writeFileSync(video, Buffer.from("mp4-bytes"));
    const refused = await call({ action: "set_background", name: "Harbor", path: video, screen: "phone" });
    expect(refused.content).toMatch(/A phone picture can be/);
    const cleared = await call({ action: "clear_background", name: "Harbor", screen: "phone" });
    expect(cleared.content).toMatch(/Phone picture: none/);
    expect(cleared.content).toMatch(/Background: background\.png/);
    // With a phone picture in place, a new window picture asks for nothing more.
    await call({ action: "set_background", name: "Harbor", path: tall, screen: "phone" });
    expect((await call({ action: "set_background", name: "Harbor", path: wide })).content).not.toMatch(/Now make/);
  });

  it("a new install's agent finds no built-in Christmas theme", async () => {
    setSetting("seasonalSkin", undefined);
    expect((await call({ action: "list" })).content).not.toMatch(/Christmas/);
    expect((await call({ action: "apply", name: "Christmas" })).isError).toBe(true);
  });

  it("turns a built-in theme on, and changes it through the user's own copy", async () => {
    setSetting("seasonalSkin", { season: "lax-christmas@2026", status: "done", previous: "", noticed: true });
    expect((await call({ action: "list" })).content).toMatch(/Christmas \(built in/);
    expect((await call({ action: "apply", name: "Christmas" })).content).toMatch(/^Turned on:/);
    expect(activeSkin()).toBe("lax-christmas");
    expect((await call({ action: "remove", name: "Christmas" })).isError).toBe(true);
    expect((await call({ action: "set_background", name: "Christmas", path: "x.png" })).content).toMatch(/copy_of/);
    const changed = await call({ action: "save", name: "Snowier", copy_of: "Christmas", effect: { kind: "snow", density: 2.5 } });
    expect(changed.content).toMatch(/^Saved theme: \(it is on now\)\nSnowier \(on now\)/);
    // The copy kept the shipped picture, took the change, and is the one now on.
    const copy = findSkin("Snowier")!;
    expect(copy).toMatchObject({ background: "background.webp", effect: { density: 2.5 } });
    expect(activeSkin()).toBe(copy.slug);
    // A theme of the user's own may share the built-in one's name; it starts empty.
    expect((await call({ action: "save", name: "Christmas", apply: false })).content).toMatch(/Background: none/);
    expect((await call({ action: "save", name: "Christmas", copy_of: "Christmas" })).isError).toBe(true);
  });

  it("saves its own moving layer for a theme", async () => {
    await call({ action: "save", name: "Meter", apply: false });
    const r = await call({ action: "set_effect_code", name: "Meter", code: "function draw(ctx, s, dt) { ctx.fillRect(0, s.h - 4, s.w * s.context, 4); }" });
    expect(r.content).toMatch(/Moving layer: custom/);
    expect((await call({ action: "set_effect_code", name: "Meter", code: "" })).isError).toBe(true);
  });

  it("turns a theme on by name, off with none, and removing the one that is on turns it off", async () => {
    await call({ action: "save", name: "Beach", apply: false });
    await call({ action: "apply", name: "beach" });
    expect(activeSkin()).toBe("beach");
    expect((await call({ action: "apply", name: "none" })).content).toMatch(/built-in look/);
    expect(activeSkin()).toBe("");
    await call({ action: "apply", name: "Beach" });
    expect((await call({ action: "remove", name: "Beach" })).content).toMatch(/in the trash/);
    expect(activeSkin()).toBe("");
    expect((await call({ action: "apply", name: "Beach" })).isError).toBe(true);
  });
});

// A friend's agent built an Old School look (a game font, stone panels,
// pillars) as a preview app, then could not install it: the only way it knew
// to change the window was self_edit, which needs a git checkout. Now a theme's
// stylesheet and files install as data, and the whole theme shares as one file.
describe("skin tool: a theme's own styling, and sharing it", () => {
  it("installs a stylesheet with its picture and font, then exports and imports it", async () => {
    await call({ action: "save", name: "OSRS", apply: false });
    const dir = join(workspaceRoot(), "skin-in");
    writeFileSync(join(dir, "stone.png"), Buffer.from("png-bytes"));
    writeFileSync(join(dir, "rs.woff2"), Buffer.from("wOF2"));
    expect((await call({ action: "add_file", name: "OSRS", path: join(dir, "stone.png") })).content).toMatch(/url\(stone\.png\)/);
    expect((await call({ action: "add_file", name: "OSRS", path: join(dir, "rs.woff2"), file_name: "runescape.woff2" })).isError).toBeFalsy();
    const refused = await call({ action: "set_style", name: "OSRS", code: "body { background: url(https://x.example/a.png) }" });
    expect(refused.isError).toBe(true);
    const styled = await call({ action: "set_style", name: "OSRS", code: "@font-face { font-family: RS; src: url(runescape.woff2) } body { font-family: RS } #sidebar { background: url(stone.png) }" });
    expect(styled.content).toMatch(/Stylesheet: style\.css/);
    expect((await call({ action: "style_guide" })).content).toMatch(/#chat-main/);

    const exported = await call({ action: "export", name: "OSRS" });
    expect(exported.content).toMatch(/osrs\.laxtheme/);
    const imported = await call({ action: "import", path: join(workspaceRoot(), "themes", "osrs.laxtheme") });
    expect(imported.content).toMatch(/Imported the shared theme as "OSRS 2" \(it is on now\)/);
    expect(activeSkin()).toBe("osrs-2");
    expect(findSkin("OSRS 2")).toMatchObject({ style: "style.css" });
  });
});
