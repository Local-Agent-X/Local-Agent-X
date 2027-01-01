/**
 * Settings → Appearance → My themes over HTTP: the user makes a theme, gives
 * it a background through the ordinary upload, and deletes it. Each change
 * tells open windows to repaint; the agent principal is refused (it has its
 * own skin tool).
 */
import { Readable } from "node:stream";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../server-context.js";
import type { Role } from "../rbac.js";
import { uploadsDir } from "../config.js";
import { loadSettings, setSetting } from "../settings.js";
import { findSkin, skinsDir } from "../skins/skin-store.js";
import { addSkinFile, setSkinEffectCode, setSkinStyle } from "../skins/skin-files.js";
import { activeSkinSlug, handleSkinRoutes } from "./skins.js";

const broadcastAll = vi.fn();

async function call(method: string, path: string, body?: unknown, role: Role = "operator") {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = { statusCode: 0, body: "" as string | Buffer, writeHead(s: number) { res.statusCode = s; return res; }, setHeader() {}, end(b?: string | Buffer) { if (b) res.body = b; return res; } };
  const ctx = { broadcastAll } as unknown as ServerContext;
  const handled = await handleSkinRoutes(method, new URL(`http://x${path}`), req as never, res as never, ctx, role);
  // JSON as JSON.parse gives it; the effect route answers plain text, kept as the string.
  const text = (b: string) => { try { return JSON.parse(b); } catch { return b; } };
  return { handled, status: res.statusCode, body: typeof res.body !== "string" ? res.body : res.body ? text(res.body) : null };
}

beforeEach(() => {
  rmSync(skinsDir(), { recursive: true, force: true });
  setSetting("skin", "");
  // An install that had the (retired) Christmas theme, so there is a built-in one to work with.
  setSetting("seasonalSkin", { season: "lax-christmas@2026", status: "done", previous: "", noticed: true });
  broadcastAll.mockReset();
});

describe("/api/skins, the themes that come with the app", () => {
  it("a new install is not shown the retired Christmas theme, and can't copy it", async () => {
    setSetting("seasonalSkin", undefined);
    expect((await call("GET", "/api/skins")).body.skins).toEqual([]);
    expect((await call("GET", "/api/skins/picture?skin=lax-christmas")).status).toBe(404);
    expect((await call("POST", "/api/skins/copy", { skin: "lax-christmas" })).status).toBe(400);
  });

  it("can be turned on, and is changed through the user's own copy", async () => {
    setSetting("skin", "lax-christmas");
    expect(activeSkinSlug()).toBe("lax-christmas");
    // The shipped one is not in the user's library, so nothing here can write to it.
    expect((await call("POST", "/api/skins/save", { ref: "lax-christmas", skin: { blur: 9 } })).status).toBe(400);
    expect((await call("POST", "/api/skins/remove", { skin: "lax-christmas" })).status).toBe(404);
    const copy = await call("POST", "/api/skins/copy", { skin: "lax-christmas" });
    expect(copy.body.skin).toMatchObject({ slug: "christmas", background: "background.webp" });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { skins: true } });
    expect((await call("POST", "/api/skins/copy", { skin: "nope" })).status).toBe(400);
  });

  it("the seasonal notice is shown until answered, and switching back restores the look", async () => {
    setSetting("skin", "lax-christmas");
    setSetting("seasonalSkin", { season: "lax-christmas@2026", status: "on", previous: "", noticed: false });
    expect((await call("GET", "/api/skins")).body.notice).toEqual({ slug: "lax-christmas", name: "Christmas" });
    expect((await call("POST", "/api/skins/season", { keep: false }, "agent")).status).toBe(403);
    expect((await call("POST", "/api/skins/season", { keep: false })).status).toBe(200);
    const after = await call("GET", "/api/skins");
    expect(after.body).toMatchObject({ active: "", notice: null });
  });
});

describe("/api/skins/picture, a theme's picture for the phone", () => {
  it("is made phone-sized (Christmas's own tall picture), and a 404 for a theme without one", async () => {
    const got = await call("GET", "/api/skins/picture?skin=lax-christmas");
    expect(got.status).toBe(200);
    const sharp = (await import("sharp")).default;
    const meta = await sharp(got.body as Buffer).metadata();
    expect(meta).toMatchObject({ format: "webp", height: 1440 });
    expect(meta.width!).toBeLessThan(meta.height!);
    await call("POST", "/api/skins/save", { skin: { name: "Plain" } });
    expect((await call("GET", "/api/skins/picture?skin=plain")).status).toBe(404);
    expect((await call("GET", "/api/skins/picture?skin=nope")).status).toBe(404);
  });

  it("is the theme's own tall phone picture when it has one, and never a video", async () => {
    const sharp = (await import("sharp")).default;
    const picture = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 3, background: "#204060" } }).png().toBuffer();
    mkdirSync(uploadsDir(), { recursive: true });
    writeFileSync(join(uploadsDir(), "wide1.png"), await picture(1600, 900));
    writeFileSync(join(uploadsDir(), "tall1.png"), await picture(900, 1950));
    writeFileSync(join(uploadsDir(), "clip1.mp4"), Buffer.from("mp4-bytes"));
    await call("POST", "/api/skins/save", { skin: { name: "City" } });
    await call("POST", "/api/skins/background", { skin: "city", upload: "/uploads/wide1.png", name: "wide.png" });
    const set = await call("POST", "/api/skins/background", { skin: "city", upload: "/uploads/tall1.png", name: "tall.png", screen: "phone" });
    expect(set.body.skin).toMatchObject({ background: "background.png", phoneBackground: "phone-background.png" });
    expect((await call("POST", "/api/skins/background", { skin: "city", upload: "/uploads/clip1.mp4", name: "clip.mp4", screen: "phone" })).status).toBe(400);

    const tall = await sharp((await call("GET", "/api/skins/picture?skin=city")).body as Buffer).metadata();
    expect(tall).toMatchObject({ width: 665, height: 1440 });
    // Without it, the phone gets the window's picture again.
    const removed = await call("POST", "/api/skins/remove-background", { skin: "city", screen: "phone" });
    expect(removed.body.skin).toMatchObject({ background: "background.png" });
    expect(removed.body.skin.phoneBackground).toBeUndefined();
    const wide = await sharp((await call("GET", "/api/skins/picture?skin=city")).body as Buffer).metadata();
    expect(wide).toMatchObject({ width: 1440, height: 810 });
  });
});

describe("/api/skins/effect, a theme's own moving layer for the phone", () => {
  it("is the code as text, and a 404 for a theme without any", async () => {
    await call("POST", "/api/skins/save", { skin: { name: "Forge" } });
    setSkinEffectCode("forge", "function draw(ctx, s, dt) { ctx.fillRect(0, 0, 1, 1); }");
    const got = await call("GET", "/api/skins/effect?skin=forge");
    expect(got.status).toBe(200);
    expect(String(got.body)).toContain("function draw(ctx, s, dt)");
    expect((await call("GET", "/api/skins/effect?skin=lax-christmas")).status).toBe(404);
    expect((await call("GET", "/api/skins/effect?skin=nope")).status).toBe(404);
  });
});

describe("/api/skins", () => {
  it("saves a theme, lists it with the effects the page can draw, and tells open windows", async () => {
    const saved = await call("POST", "/api/skins/save", { skin: { name: "Winter Lodge", opacity: 0.5, slug: "../evil", background: "../x.png", effect: { kind: "snow" } } });
    expect(saved.status).toBe(200);
    expect(saved.body.skin).toMatchObject({ name: "Winter Lodge", slug: "winter-lodge", opacity: 0.5, effect: { kind: "snow" } });
    expect(saved.body.skin.background).toBeUndefined();
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { skins: true } });
    const listed = await call("GET", "/api/skins", undefined, "readonly");
    // The user's own first, then the ones that come with the app.
    expect(listed.body).toMatchObject({ active: "", notice: null, skins: [{ slug: "winter-lodge" }, { slug: "lax-christmas", builtin: true }] });
    expect(listed.body.effects).toContain("snow");
  });

  it("copies an uploaded picture in as the background, and takes it out again", async () => {
    await call("POST", "/api/skins/save", { skin: { name: "Beach" } });
    mkdirSync(uploadsDir(), { recursive: true });
    writeFileSync(join(uploadsDir(), "abc123.png"), Buffer.from("png-bytes"));
    const set = await call("POST", "/api/skins/background", { skin: "beach", upload: "/uploads/abc123.png", name: "sunset.png" });
    expect(set.body.skin.background).toBe("background.png");
    expect((await call("POST", "/api/skins/background", { skin: "beach", upload: "/uploads/../settings.json", name: "x.png" })).status).toBe(400);
    expect((await call("POST", "/api/skins/remove-background", { skin: "beach" })).body.skin.background).toBeUndefined();
  });

  // A theme ships its own notification sounds: the desktop app plays one at
  // random when the user's notification sound is the theme's (skin-sounds.js).
  it("adds uploaded sounds to a theme, up to ten, refuses big or non-sound files, and removes one", async () => {
    await call("POST", "/api/skins/save", { skin: { name: "Arcade" } });
    mkdirSync(uploadsDir(), { recursive: true });
    for (let i = 1; i <= 11; i++) writeFileSync(join(uploadsDir(), `beep${i}.mp3`), Buffer.alloc(64, i));
    writeFileSync(join(uploadsDir(), "big.wav"), Buffer.alloc(2 * 1024 * 1024 + 1, 1));
    writeFileSync(join(uploadsDir(), "notes.txt"), "hi");

    const first = await call("POST", "/api/skins/sound", { skin: "arcade", upload: "/uploads/beep1.mp3", name: "Coin Pickup.mp3" });
    expect(first.status).toBe(200);
    expect(first.body.skin.sounds).toEqual(["sound-Coin-Pickup.mp3"]);
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { skins: true } });
    expect(existsSync(join(skinsDir(), "arcade", "sound-Coin-Pickup.mp3"))).toBe(true);

    const again = await call("POST", "/api/skins/sound", { skin: "arcade", upload: "/uploads/beep2.mp3", name: "Coin Pickup.mp3" });
    expect(again.body.skin.sounds, "the same name replaces, it does not add").toHaveLength(1);

    expect((await call("POST", "/api/skins/sound", { skin: "arcade", upload: "/uploads/big.wav", name: "big.wav" })).body.error).toMatch(/over 2 MB/);
    expect((await call("POST", "/api/skins/sound", { skin: "arcade", upload: "/uploads/notes.txt", name: "notes.txt" })).body.error).toMatch(/can be \.mp3/);

    for (let i = 2; i <= 10; i++) await call("POST", "/api/skins/sound", { skin: "arcade", upload: `/uploads/beep${i}.mp3`, name: `beep${i}.mp3` });
    expect(findSkin("arcade")!.sounds).toHaveLength(10);
    const eleventh = await call("POST", "/api/skins/sound", { skin: "arcade", upload: "/uploads/beep11.mp3", name: "beep11.mp3" });
    expect(eleventh.body.error).toMatch(/up to 10 sounds/);

    const removed = await call("POST", "/api/skins/remove-sound", { skin: "arcade", sound: "sound-beep5.mp3" });
    expect(removed.body.skin.sounds).toHaveLength(9);
    expect(removed.body.skin.sounds).not.toContain("sound-beep5.mp3");
    expect(existsSync(join(skinsDir(), "arcade", "sound-beep5.mp3")), "moved to the trash").toBe(false);
    // Saving the theme's other fields keeps its sounds.
    await call("POST", "/api/skins/save", { ref: "arcade", skin: { dim: 0.4 } });
    expect(findSkin("arcade")!.sounds).toHaveLength(9);
  });

  it("reports the skin that is on, and goes back to the built-in look when it is deleted", async () => {
    await call("POST", "/api/skins/save", { skin: { name: "Beach" } });
    setSetting("skin", "beach");
    expect(activeSkinSlug()).toBe("beach");
    expect((await call("GET", "/api/skins")).body.active).toBe("beach");
    expect((await call("POST", "/api/skins/remove", { skin: "Beach" })).status).toBe(200);
    expect(findSkin("beach")).toBeNull();
    expect((loadSettings() as Record<string, unknown>).skin).toBe("");
    // A setting naming a skin that is gone reads as none.
    setSetting("skin", "beach");
    expect(activeSkinSlug()).toBe("");
  });

  it("refuses the agent, a read-only caller's changes, and an unknown theme", async () => {
    expect((await call("GET", "/api/skins", undefined, "agent")).status).toBe(403);
    expect((await call("POST", "/api/skins/save", { skin: { name: "X" } }, "readonly")).status).toBe(403);
    expect((await call("POST", "/api/skins/remove", { skin: "nope" })).status).toBe(404);
    expect((await call("POST", "/api/skins/save", { skin: {} })).status).toBe(400);
    expect(broadcastAll).not.toHaveBeenCalled();
  });
});

describe("/api/skins, a theme's stylesheet and sharing it", () => {
  async function styled() {
    const made = (await call("POST", "/api/skins/save", { skin: { name: "Stone" } })).body.skin;
    addSkinFile(made.slug, { name: "stone.png", data: Buffer.from("89504e470d0a1a0a", "hex") });
    await setSkinStyle(made.slug, "#sidebar { background: url(stone.png) }");
    return made.slug as string;
  }

  it("serves the stylesheet, and never one that fails the check", async () => {
    const slug = await styled();
    const served = await call("GET", `/api/skins/style?skin=${slug}`);
    expect(served.status).toBe(200);
    expect(served.body).toContain("url(stone.png)");
    // Edited by hand (or synced in) to reach the network: not served.
    writeFileSync(join(skinsDir(), slug, "style.css"), "body { background: url(https://evil.example/x.png) }");
    expect((await call("GET", `/api/skins/style?skin=${slug}`)).status).toBe(404);
  });

  it("lists what of the stylesheet the phone draws, and nothing for a theme that styles none of it", async () => {
    const slug = await styled();
    const plain = (await call("GET", "/api/skins")).body.skins.find((s: { slug: string }) => s.slug === slug);
    expect(plain.phoneParts).toBeUndefined();
    await setSkinStyle(slug, ".msg.user { background: #3a2a10; border: 2px solid #ffb000; border-radius: 4px }");
    const styledNow = (await call("GET", "/api/skins", undefined, "readonly")).body.skins.find((s: { slug: string }) => s.slug === slug);
    expect(styledNow.phoneParts).toEqual({ userMessage: { background: "#3a2a10", border: { width: 2, color: "#ffb000" }, radius: 4 } });
  });

  it("exports a theme as one file and imports it beside the user's own", async () => {
    const slug = await styled();
    const exported = await call("GET", `/api/skins/export?skin=${slug}`);
    expect(exported.status).toBe(200);
    mkdirSync(uploadsDir(), { recursive: true });
    writeFileSync(join(uploadsDir(), "shared.laxtheme"), exported.body as Buffer);
    broadcastAll.mockReset();
    const imported = await call("POST", "/api/skins/import", { upload: "/uploads/shared.laxtheme" });
    expect(imported.status).toBe(200);
    expect(imported.body.skin).toMatchObject({ name: "Stone 2", style: "style.css" });
    expect(broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { skins: true } });
    expect((await call("POST", "/api/skins/import", { upload: "/uploads/missing.laxtheme" })).status).toBe(400);
    expect((await call("POST", "/api/skins/import", { upload: "/uploads/shared.laxtheme" }, "agent")).status).toBe(403);
  });
});
