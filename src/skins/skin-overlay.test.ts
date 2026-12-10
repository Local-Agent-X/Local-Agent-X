/**
 * A theme's overlay: drawn over the app in one corner, from code that runs
 * only in the sandboxed frame, clicked only through fixed actions, and set
 * aside while an approval waits. These hold the server side and the page's
 * side of those rules together.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { findSkin, saveSkin, skinDir, skinsDir } from "./skin-store.js";
import { setSkinOverlay } from "./skin-files.js";
import { exportSkin, importSkin, ThemeShareError } from "./skin-share.js";
import { OVERLAY_ACTIONS, OVERLAY_MAX, normalizeOverlay } from "./skin-overlay.js";

beforeEach(() => { rmSync(skinsDir(), { recursive: true, force: true }); });

const HUD = "function draw(ctx, s) { ctx.fillRect(0, 0, s.w * (s.usage[0] ? 1 - s.usage[0].used : 1), 8); }";
const page = (file: string) => readFileSync(join(process.cwd(), "public", file), "utf-8");

async function osrsHud() {
  saveSkin({ name: "OSRS" });
  return setSkinOverlay("OSRS", {
    code: HUD,
    place: { corner: "top-right", width: 220, height: 260, spots: [{ x: 180, y: 220, w: 32, h: 32, action: "settings", label: "Logout" }] },
  });
}

describe("a theme's overlay", () => {
  it("is saved with its code, its place and its click spots", async () => {
    const skin = await osrsHud();
    expect(skin.overlay).toEqual({
      code: "overlay.js", corner: "top-right", width: 220, height: 260, offsetX: 12, offsetY: 48,
      spots: [{ x: 180, y: 220, w: 32, h: 32, action: "settings", label: "Logout" }],
    });
    expect(readFileSync(join(skinDir(skin.slug), "overlay.js"), "utf-8")).toBe(HUD);
    expect(findSkin("OSRS")?.overlay?.width).toBe(220);
  });

  it("moves without new code, and is refused code that draws nothing", async () => {
    await osrsHud();
    expect((await setSkinOverlay("OSRS", { place: { corner: "bottom-left" } })).overlay?.corner).toBe("bottom-left");
    await expect(setSkinOverlay("OSRS", { code: "fetch('https://evil.example')" })).rejects.toThrow(/must define draw/);
    saveSkin({ name: "Plain" });
    await expect(setSkinOverlay("Plain", { place: { corner: "top-left" } })).rejects.toThrow(/no overlay yet/);
  });

  it("keeps every number in bounds and every spot inside the box, with only the fixed actions", () => {
    const o = normalizeOverlay({
      corner: "middle", width: 5000, height: 10, offsetX: -40,
      spots: [
        { x: 9999, y: 0, w: 9999, h: 20, action: "settings", label: "x".repeat(80) },
        { x: 0, y: 0, w: 10, h: 10, action: "approve" },
        { x: 0, y: 0, w: 10, h: 10, action: "toString" },
        ...Array.from({ length: 20 }, () => ({ x: 0, y: 0, w: 10, h: 10, action: "new_chat" })),
      ],
    }, "overlay.js")!;
    expect(o).toMatchObject({ corner: "top-right", width: OVERLAY_MAX.width, height: 64, offsetX: 0 });
    for (const s of o.spots) {
      expect(s.x + s.w).toBeLessThanOrEqual(o.width);
      expect(s.y + s.h).toBeLessThanOrEqual(o.height);
      expect(Object.keys(OVERLAY_ACTIONS)).toContain(s.action);
    }
    expect(o.spots).toHaveLength(OVERLAY_MAX.spots);
    expect(o.spots[0].label).toHaveLength(40);
    expect(normalizeOverlay({ width: 100 }, "effect.js")).toBeUndefined();
  });

  it("goes with a shared theme, and its code is checked on the way in", async () => {
    const mine = await osrsHud();
    const file = JSON.parse(exportSkin(mine.slug).data.toString("utf-8"));
    expect(Object.keys(file.files)).toContain("overlay.js");
    const theirs = importSkin(JSON.stringify(file));
    expect(theirs.overlay?.spots[0].label).toBe("Logout");
    expect(readFileSync(join(skinDir(theirs.slug), "overlay.js"), "utf-8")).toBe(HUD);

    file.files["overlay.js"] = Buffer.from("document.cookie").toString("base64");
    expect(() => importSkin(JSON.stringify(file))).toThrow(ThemeShareError);
    delete file.files["overlay.js"];
    expect(importSkin(JSON.stringify(file)).overlay).toBeUndefined();
  });

  it("comes out with its code to the trash", async () => {
    const skin = await osrsHud();
    const cleared = await setSkinOverlay(skin.slug, { remove: true });
    expect(cleared.overlay).toBeUndefined();
    expect(existsSync(join(skinDir(skin.slug), "overlay.js"))).toBe(false);
  });
});

describe("the overlay on the page", () => {
  const host = page("js/skin-overlay.js");

  it("runs the theme's code only in the sandboxed frame, never in the page", () => {
    expect(host).toMatch(/laxSandboxFrame\('skin-overlay-frame', 'lax-overlay-error'\)/);
    expect(host).not.toMatch(/\beval\(|new Function\(|createElement\('script'\)|innerHTML/);
    expect(page("css/app.css")).toMatch(/#skin-overlay-frame\{[^}]*pointer-events:none/);
  });

  it("clicks run one of the server's fixed actions, and no other", () => {
    const block = host.slice(host.indexOf("var ACTIONS = {"), host.indexOf("};", host.indexOf("var ACTIONS = {")));
    const onPage = [...block.matchAll(/^\s+([a-z_]+): function/gm)].map((m) => m[1]);
    expect(onPage.sort()).toEqual(Object.keys(OVERLAY_ACTIONS).sort());
  });

  it("hides while an approval waits, by the same check that sets the theme's stylesheet aside", () => {
    expect(page("js/skin-style.js")).toMatch(/window\.laxApprovalWaiting = waiting/);
    expect(host).toMatch(/addEventListener\('lax-approval-waiting', guard\)/);
    expect(host).toMatch(/laxApprovalWaiting\(\) \? 'hidden'/);
  });

  it("sits over the panels but under menus, dialogs and the window's own controls", () => {
    const z = Number(/#skin-overlay\{[^}]*z-index:(\d+)/.exec(page("css/app.css"))?.[1]);
    expect(z).toBeGreaterThan(1000);
    expect(z).toBeLessThan(1100); // #sidebar-controls, menus at 1500, Settings at 10000
  });

  it("loads after the frame it uses and the check that hides it", () => {
    const html = page("app.html");
    const at = (name: string) => html.indexOf(`/js/${name}.js`);
    expect(at("skin-effect-frame")).toBeLessThan(at("skin-overlay"));
    expect(at("skin-style")).toBeLessThan(at("skin-overlay"));
  });
});
