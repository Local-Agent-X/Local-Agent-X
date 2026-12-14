// The skin library over HTTP, for Settings → Appearance → My themes
// (public/js/settings-skins.js) and the layer that paints a skin
// (public/js/skin.js).
//
// GET  /api/skins                    → { skins: Skin[], active: slug | "", effects: string[], notice: { slug, name } | null }
//                                      skins: the user's own, then the built-in ones (builtin: true); a skin with a
//                                      stylesheet carries phoneParts, what of it the phone draws (skin-phone-parts.ts)
// GET  /api/skins/picture?skin=<slug> → a skin's background as a phone-sized webp (skin-phone-picture.ts); 404 when it has none
// GET  /api/skins/effect?skin=<slug>  → a skin's own effect code, as text, for the phone to run in its sandbox; 404 when none
//      These three are all the paired phone reaches here (broker-transport/device-paths.ts): it reads, never changes.
// GET  /api/skins/style?skin=<slug>  → the skin's stylesheet, checked again as it is served (skin-style.ts); 404 when none or refused
// GET  /api/skins/export?skin=<slug> → the theme as one .laxtheme file to share (skin-share.ts)
// POST /api/skins/import             { upload: "/uploads/<file>" } — a shared theme, added beside the user's own
// POST /api/skins/save               { ref?, skin: { name, colors, fit, opacity, blur, dim, graphic, effect } }
// POST /api/skins/background         { skin, upload: "/uploads/<file>", name, screen? }  — copies a file the page uploaded
// POST /api/skins/remove-background  { skin, screen? }
//      screen "phone": the theme's tall picture for the paired phone (skin-files.ts), else the window's
// POST /api/skins/sound              { skin, upload: "/uploads/<file>", name }  — adds one of the theme's notification sounds
// POST /api/skins/remove-sound       { skin, sound }
// POST /api/skins/remove             { skin }
// POST /api/skins/copy               { skin }  — the user's own copy of a built-in theme, to change
// POST /api/skins/season             { keep }  — the answer to the seasonal theme's one-time notice
//
// Which skin is on is the `skin` setting, saved through POST /api/settings
// like the palette. Files arrive through the ordinary /api/upload (its size,
// type and magic checks) and are copied into the skin's own folder. The agent
// edits the same library through its `skin` tool; this route is the user's,
// so the agent principal is refused. Every change broadcasts
// settings_changed { skins: true }.

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { RouteHandler } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import { applySettings } from "../settings-apply.js";
import { loadSettings } from "../settings.js";
import { SKIN_BUILTIN_EFFECTS, findSkin, saveSkin, skinDir, type SkinInput } from "../skins/skin-store.js";
import { copyBuiltinSkin, findAnySkin, listAllSkins } from "../skins/builtin-skins.js";
import { answerSeasonalNotice, pendingSeasonalNotice } from "../skins/seasonal-skin.js";
import { addSkinSound, clearSkinBackground, removeSkin, removeSkinSound, setSkinBackground, type SkinScreen } from "../skins/skin-files.js";
import { phoneSkinPicture, skinEffectCode } from "../skins/skin-phone-picture.js";
import { skinFileNames } from "../skins/skin-files.js";
import { exportSkin, importSkin } from "../skins/skin-share.js";
import { checkSkinStyle } from "../skins/skin-style.js";
import { skinPhoneParts } from "../skins/skin-phone-parts.js";
import { uploadedFile } from "./brands.js";

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const screenOf = (v: unknown): SkinScreen => (v === "phone" ? "phone" : "window");

/** The skin that is on, or "" when it is the built-in look (or the skin is gone). */
export function activeSkinSlug(): string {
  const slug = str((loadSettings() as Record<string, unknown>).skin);
  return slug && findAnySkin(slug)?.slug === slug ? slug : "";
}

/** A skin's stylesheet as the window may apply it: checked again here, so a
 *  file edited by hand or synced in can never reach the window unchecked. */
function servedStyle(ref: string): string | null {
  const skin = findSkin(ref);
  if (!skin?.style) return null;
  try { return checkSkinStyle(readFileSync(join(skinDir(skin.slug), skin.style), "utf-8"), skinFileNames(skin.slug)); }
  catch { return null; }
}

/** A skin with the parts of its stylesheet the paired phone draws, when it styles any. */
function withPhoneParts<T extends { slug: string; style?: string }>(skin: T): T {
  const css = skin.style ? servedStyle(skin.slug) : null;
  const phoneParts = css === null ? {} : skinPhoneParts(css);
  return Object.keys(phoneParts).length > 0 ? { ...skin, phoneParts } : skin;
}

/** The fields the page may set: everything but the files, which have their own calls. */
function inputOf(raw: unknown): SkinInput {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const pick = ["name", "colors", "fit", "opacity", "blur", "dim", "graphic", "effect"] as const;
  return Object.fromEntries(pick.filter((k) => k in r).map((k) => [k, r[k]])) as SkinInput;
}

export const handleSkinRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== "/api/skins" && !url.pathname.startsWith("/api/skins/")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role === "agent") { json(403, { error: "Themes are edited by the user in Settings; the agent uses its skin tool." }); return true; }

  if (method === "GET" && url.pathname === "/api/skins") {
    json(200, { skins: listAllSkins().map(withPhoneParts), active: activeSkinSlug(), effects: [...SKIN_BUILTIN_EFFECTS], notice: pendingSeasonalNotice() });
    return true;
  }
  if (method === "GET" && url.pathname === "/api/skins/picture") {
    const picture = await phoneSkinPicture(url.searchParams.get("skin") ?? "").catch(() => null);
    if (!picture) { json(404, { error: "That theme has no picture" }); return true; }
    res.writeHead(200, { "Content-Type": "image/webp", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
    res.end(picture);
    return true;
  }
  if (method === "GET" && url.pathname === "/api/skins/effect") {
    const code = skinEffectCode(url.searchParams.get("skin") ?? "");
    if (code === null) { json(404, { error: "That theme has no effect code" }); return true; }
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
    res.end(code);
    return true;
  }
  if (method === "GET" && url.pathname === "/api/skins/style") {
    const css = servedStyle(url.searchParams.get("skin") ?? "");
    if (css === null) { json(404, { error: "That theme has no stylesheet" }); return true; }
    res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
    res.end(css);
    return true;
  }
  if (method === "GET" && url.pathname === "/api/skins/export") {
    try {
      const { fileName, data } = exportSkin(url.searchParams.get("skin") ?? "");
      res.writeHead(200, { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="${fileName}"`, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
      res.end(data);
    } catch (e) { json(404, { error: (e as Error).message }); }
    return true;
  }
  if (method !== "POST") return false;
  if (role !== "operator" && role !== "user") { json(403, { error: "Changing themes requires operator or user role" }); return true; }
  const body = await safeParseBody(req);
  if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
  const changed = (data: Record<string, unknown>) => {
    ctx.broadcastAll({ type: "settings_changed", settings: { skins: true } });
    json(200, { ok: true, ...data });
  };

  try {
    if (url.pathname === "/api/skins/save") {
      changed({ skin: saveSkin(inputOf(body.skin), str(body.ref) || undefined) });
      return true;
    }
    if (url.pathname === "/api/skins/season") {
      // Going back turns the skin off through the `skin` setting, which every tab follows.
      await answerSeasonalNotice(body.keep !== false);
      changed({});
      return true;
    }
    if (url.pathname === "/api/skins/copy") {
      changed({ skin: await copyBuiltinSkin(str(body.skin)) });
      return true;
    }
    if (url.pathname === "/api/skins/import") {
      const data = uploadedFile(str(body.upload));
      if (!data) { json(400, { error: "Upload the theme file first." }); return true; }
      changed({ skin: importSkin(data) });
      return true;
    }
    const skin = findSkin(str(body.skin));
    if (!skin) { json(404, { error: `No saved theme "${str(body.skin)}".` }); return true; }
    if (url.pathname === "/api/skins/background") {
      const data = uploadedFile(str(body.upload));
      if (!data) { json(400, { error: "Upload the file first." }); return true; }
      changed({ skin: await setSkinBackground(skin.slug, { name: basename(str(body.name) || "file"), data }, screenOf(body.screen)) });
      return true;
    }
    if (url.pathname === "/api/skins/sound") {
      const data = uploadedFile(str(body.upload));
      if (!data) { json(400, { error: "Upload the file first." }); return true; }
      changed({ skin: addSkinSound(skin.slug, { name: basename(str(body.name) || "sound"), data }) });
      return true;
    }
    if (url.pathname === "/api/skins/remove-sound") { changed({ skin: await removeSkinSound(skin.slug, str(body.sound)) }); return true; }
    if (url.pathname === "/api/skins/remove-background") { changed({ skin: await clearSkinBackground(skin.slug, screenOf(body.screen)) }); return true; }
    if (url.pathname === "/api/skins/remove") {
      const wasOn = activeSkinSlug() === skin.slug;
      await removeSkin(skin.slug);
      // The window goes back to the built-in look, here and in every open tab.
      if (wasOn) await applySettings({ skin: "" });
      changed({ removed: skin.name });
      return true;
    }
  } catch (e) {
    json(400, { error: (e as Error).message });
    return true;
  }
  return false;
};
