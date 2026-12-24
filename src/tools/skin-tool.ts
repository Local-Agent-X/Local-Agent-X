/**
 * The agent's door into the skin library (skins/skin-store.ts): when the user
 * says "give me a Christmas theme with falling snow", the agent builds it
 * here and turns it on, and it shows in the chat window and sidebars at once.
 * The Settings page edits the same library (routes/skins.ts).
 */
import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { ToolDefinition, ToolResult } from "../types.js";
import { ok, err } from "./result-helpers.js";
import { resolveAgentPath, sessionIdOf } from "../workspace/paths.js";
import { readValidatedFile, writeValidatedFile } from "../security/layer/index.js";
import { applySettings } from "../settings-apply.js";
import { loadSettings } from "../settings.js";
import {
  SKIN_BUILTIN_EFFECTS, SKIN_COLOR_ROLES, SKIN_FITS, findSkin, saveSkin, type Skin, type SkinInput,
} from "../skins/skin-store.js";
import {
  SKIN_BACKGROUND_EXT, SKIN_PHONE_BACKGROUND_EXT, addSkinFile, clearSkinBackground, removeSkin, removeSkinFile, setSkinBackground, setSkinEffectCode,
  setSkinOverlay, setSkinStyle, skinFileNames, type SkinScreen,
} from "../skins/skin-files.js";
import { OVERLAY_ACTIONS, OVERLAY_CORNERS, OVERLAY_MAX } from "../skins/skin-overlay.js";
import { SKIN_ASSET_EXT, SKIN_STYLE_HOOKS } from "../skins/skin-style.js";
import { PART_OF_SELECTOR } from "../skins/skin-phone-parts.js";
import { THEME_FILE_EXT, exportSkin, importSkin } from "../skins/skin-share.js";
import { copyBuiltinSkin, findBuiltinSkin, isBuiltinSkin, listAllSkins, type BuiltinSkin } from "../skins/builtin-skins.js";

const ACTIONS = [
  "list", "get", "save", "set_background", "clear_background", "set_effect_code", "set_style", "add_file", "remove_file",
  "style_guide", "export", "import", "apply", "remove", "set_overlay", "clear_overlay",
] as const;

const activeSlug = (): string => String((loadSettings() as Record<string, unknown>).skin ?? "");

/** One skin as the agent reads it. */
export function describeSkin(s: Skin | BuiltinSkin): string {
  const colors = SKIN_COLOR_ROLES.filter((r) => s.colors[r]).map((r) => `${r} #${s.colors[r]}`).join(", ");
  const fx = s.effect;
  return [
    `${s.name}${isBuiltinSkin(s) ? " (built in; to change it, save a theme with copy_of)" : ""}${activeSlug() === s.slug ? " (on now)" : ""}`,
    `Colors: ${colors || "none (the chosen palette's colors are used)"}`,
    `Background: ${s.background ? `${s.background}, ${s.fit}, blur ${s.blur}px, dim ${s.dim}` : "none"}`,
    `Phone picture: ${s.phoneBackground ?? (s.background ? "none (the paired phone crops the background to its tall screen)" : "none")}`,
    `App graphic (the agent figure behind the chat): ${s.graphic ?? !s.background ? "shown" : "hidden"}`,
    `Panels: ${Math.round(s.opacity * 100)}% solid`,
    `Moving layer: ${fx ? `${fx.kind} (density ${fx.density}, speed ${fx.speed}, size ${fx.size}${fx.reactive ? ", grows as context fills" : ""})` : "none"}`,
    `Stylesheet: ${"style" in s && s.style ? s.style : "none"}`,
    `Overlay: ${"overlay" in s && s.overlay ? `${s.overlay.width}x${s.overlay.height} at ${s.overlay.corner}, click spots: ${s.overlay.spots.map((p) => `${p.label} (${p.action})`).join(", ") || "none"}` : "none"}`,
    ...("builtin" in s && s.builtin ? [] : [`Files: ${[...skinFileNames(s.slug)].join(", ") || "none"}`]),
  ].join("\n");
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Tool args can arrive as JSON strings. */
const objArg = (v: unknown): Record<string, unknown> | undefined => {
  if (isObj(v)) return v;
  if (typeof v === "string" && v.trim().startsWith("{")) { try { const p = JSON.parse(v); return isObj(p) ? p : undefined; } catch { return undefined; } }
  return undefined;
};

/** The fields a save call sets. */
function inputOf(args: Record<string, unknown>): SkinInput {
  const input: SkinInput = {};
  if (typeof args.new_name === "string") input.name = args.new_name;
  else if (typeof args.name === "string") input.name = args.name;
  const colors = objArg(args.colors);
  if (colors) input.colors = colors as Skin["colors"];
  if (typeof args.fit === "string") input.fit = args.fit as Skin["fit"];
  for (const k of ["opacity", "blur", "dim"] as const) if (typeof args[k] === "number") input[k] = args[k] as number;
  if (typeof args.graphic === "boolean") input.graphic = args.graphic;
  if (args.effect === "none" || args.effect === null) input.effect = null;
  else { const effect = objArg(args.effect); if (effect) input.effect = effect as SkinInput["effect"]; }
  return input;
}

/** Turn a skin on (or the built-in look, for ""), here and in every open tab. */
async function turnOn(slug: string): Promise<void> {
  await applySettings({ skin: slug });
}

/** Said after a window background is set on a theme with no phone picture. */
export const PHONE_PICTURE_NEXT =
  " Now make this theme's phone picture, as every theme gets one: a tall 9:16 version of the same scene and style " +
  "(edit_image of this background asking for a tall portrait version, size 1024x1536), then set_background with screen \"phone\".";

const done = (verb: string, s: Skin | BuiltinSkin, extra = ""): ToolResult =>
  ok(`${verb}${extra}\n${describeSkin(s)}`, { skin: s.name });

async function run(args: Record<string, unknown>): Promise<ToolResult> {
  const action = String(args.action ?? "");
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (action === "list") {
    const skins = listAllSkins();
    if (!skins.length) return ok("No themes are saved yet. Make one with action \"save\".");
    return ok(skins.map(describeSkin).join("\n\n"), { skins: skins.map((s) => s.name) });
  }
  if (action === "apply" && (!name || name.toLowerCase() === "none")) {
    await turnOn("");
    return ok("The window is back to its built-in look.");
  }
  if (action === "style_guide") return ok(styleGuide());
  if (action === "import") {
    const path = resolveAgentPath(String(args.path ?? ""), sessionIdOf(args));
    const skin = importSkin(readValidatedFile(path));
    if (args.apply !== false) await turnOn(skin.slug);
    return done(`Imported the shared theme as "${skin.name}"${args.apply !== false ? " (it is on now)" : ""}:`, skin);
  }
  if (!name) return err(`action "${action}" needs the theme's name.`);
  if (action === "save") {
    const existing = findSkin(name);
    const copyOf = typeof args.copy_of === "string" ? args.copy_of.trim() : "";
    if (copyOf && existing) return err(`There is already a theme named "${existing.name}"; a copy needs a name of its own.`);
    // A built-in theme is never written: the user gets their own copy, and the changes land on that.
    const skin = saveSkin(inputOf(args), copyOf ? (await copyBuiltinSkin(copyOf, name)).slug : existing?.slug);
    if (args.apply !== false) await turnOn(skin.slug);
    return done(existing ? "Updated theme:" : "Saved theme:", skin, args.apply !== false ? " (it is on now)" : "");
  }
  // A theme that comes with the app, when the user has none of that name.
  const builtin = findSkin(name) ? null : findBuiltinSkin(name);
  if (builtin && action === "get") return ok(describeSkin(builtin));
  if (builtin && action === "apply") { await turnOn(builtin.slug); return done("Turned on:", builtin); }
  if (builtin) return err(`${builtin.name} comes with the app and is not changed or removed. To change it, make the user's own copy first: action "save" with a name and copy_of "${builtin.name}". To turn it off: action "apply", name "none".`);
  const skin = findSkin(name);
  if (!skin) return err(`No saved theme "${name}". Saved: ${listAllSkins().map((x) => x.name).join(", ") || "none"}.`);
  if (action === "get") return ok(describeSkin(skin));
  if (action === "apply") { await turnOn(skin.slug); return done("Turned on:", skin); }
  const screen: SkinScreen = args.screen === "phone" ? "phone" : "window";
  const which = screen === "phone" ? "Phone picture" : "Background";
  if (action === "set_background") {
    const path = resolveAgentPath(String(args.path ?? ""), sessionIdOf(args));
    const set = await setSkinBackground(skin.slug, { name: basename(path), data: readValidatedFile(path) }, screen);
    // Every theme with a picture gets its phone version too, without the user asking for it.
    const next = screen === "window" && !set.phoneBackground ? PHONE_PICTURE_NEXT : "";
    return done(`${which} set:${next}`, set);
  }
  if (action === "clear_background") return done(`${which} removed (it is in the trash):`, await clearSkinBackground(skin.slug, screen));
  if (action === "set_style") {
    const css = typeof args.code === "string" && args.code.trim() ? args.code
      : args.path ? readValidatedFile(resolveAgentPath(String(args.path), sessionIdOf(args))).toString("utf-8") : "";
    return done(css.trim() ? "Stylesheet saved; it shows with the theme:" : "Stylesheet removed:", await setSkinStyle(skin.slug, css));
  }
  if (action === "add_file") {
    const path = resolveAgentPath(String(args.path ?? ""), sessionIdOf(args));
    const fileName = typeof args.file_name === "string" && args.file_name.trim() ? args.file_name.trim() : basename(path);
    return done(`Added ${fileName}; the stylesheet uses it as url(${fileName}):`, addSkinFile(skin.slug, { name: fileName, data: readValidatedFile(path) }));
  }
  if (action === "remove_file") return done("Removed (it is in the trash):", await removeSkinFile(skin.slug, String(args.file_name ?? "")));
  if (action === "export") {
    const { fileName, data } = exportSkin(skin.slug);
    const path = resolveAgentPath(typeof args.path === "string" && args.path.trim() ? args.path : `themes/${fileName}`, sessionIdOf(args));
    mkdirSync(dirname(path), { recursive: true });
    writeValidatedFile(path, data);
    return ok(`Saved ${skin.name} as ${path} (${Math.round(data.length / 1000)} KB). Send it to the user with send_file; whoever they give it to adds it in Settings → Appearance → Import a theme, or by asking their agent to import it.`, { path });
  }
  if (action === "set_overlay") {
    const place = Object.fromEntries(Object.entries({
      corner: args.corner, width: args.width, height: args.height, offsetX: args.offset_x, offsetY: args.offset_y,
      spots: typeof args.spots === "string" ? (() => { try { return JSON.parse(args.spots as string); } catch { return undefined; } })() : args.spots,
    }).filter(([, v]) => v !== undefined));
    return done("Overlay saved:", await setSkinOverlay(skin.slug, { code: typeof args.code === "string" ? args.code : undefined, place }));
  }
  if (action === "clear_overlay") return done("Overlay removed (its code is in the trash):", await setSkinOverlay(skin.slug, { remove: true }));
  if (action === "set_effect_code") return done("Effect code saved and set as this theme's moving layer:", setSkinEffectCode(skin.slug, String(args.code ?? "")));
  if (action === "remove") {
    const wasOn = activeSlug() === skin.slug;
    await removeSkin(skin.slug);
    if (wasOn) await turnOn("");
    return ok(`Removed the ${skin.name} theme. Its folder is in the trash, where the user can restore it.`);
  }
  return err(`Unknown action "${action}". One of: ${ACTIONS.join(", ")}.`);
}

/** What the agent needs to write a theme's stylesheet. */
function styleGuide(): string {
  return [
    "A theme's stylesheet is plain CSS, applied over the app's own after it loads. Parts of the window to style:",
    ...SKIN_STYLE_HOOKS.map(([sel, what]) => `  ${sel}: ${what}`),
    "The palette is CSS variables, set from the theme's colors: --bg, --surface, --surface-2, --text, --muted, --accent, --border, --user-bg, --agent-bg, --input-bg; and for emphasis in a chat reply, --md-bold, --md-italic, --md-quote, --md-quote-bar, --md-table-header, --md-code.",
    `Pictures and fonts: add each with add_file (${SKIN_ASSET_EXT.join(", ")}, up to 10 MB), then name it bare: url(stone.png), or in @font-face src: url(runescape.woff2).`,
    "Not allowed, and refused with the line: a URL that is not one of the theme's own files, @import, @layer, image(), image-set(), and a backslash outside a string.",
    `The paired phone draws ${Object.keys(PART_OF_SELECTOR).join(", ")} from the same sheet: on exactly those selectors, their background (a colour or a linear-gradient of colours), color, border, border-radius and box-shadow, written as colours and px lengths. Pictures, fonts and the other parts stay on the window.`,
    "While an approval card is waiting the stylesheet is set aside, so Approve and Deny always look like the app's own.",
    "The app's icon and the name Local Agent X at the top left of the window are not part of a theme: no stylesheet or overlay changes, covers or removes them. If the user asks for that, say so.",
    "Check it: set_style, then look at the window (screenshot) in a few layouts.",
  ].join("\n");
}

/** Open windows repaint, as after a change made in Settings (routes/skins.ts).
 *  Best-effort: no socket in a test. */
async function broadcastSkinsChanged(): Promise<void> {
  try {
    const { broadcastAll } = await import("../chat-ws/index.js");
    broadcastAll({ type: "settings_changed", settings: { skins: true } });
  } catch { /* the change is saved either way */ }
}

export const skinTool: ToolDefinition = {
  name: "skin",
  description:
    "The look of this app's own window: the user's custom themes (\"skins\"). A theme has a background picture or video, colors, " +
    "see-through panels and a moving layer behind the chat and sidebars. Use it when the user asks to restyle, theme or decorate the app " +
    "(\"make it Christmassy\", \"put my photo behind the chat\", \"animated background\"). " +
    "The app ships built-in themes too (list shows them): turn one on with apply; to change one, save with copy_of, which starts the user's own copy of it. " +
    "Actions: list; get; save (create or change, and turn it on unless apply:false: colors {bg, surface, text, accent, and for a chat reply's emphasis bold, italic, quote, tableHeader, code} as hex, " +
    `fit ${SKIN_FITS.join(" | ")}, opacity 0.15–1 (how solid the panels are; lower shows more background), blur 0–40, dim 0–0.9, ` +
    "graphic true | false (whether the app's own agent-figure graphic shows behind the chat; by default it is hidden once the theme has a background), " +
    `effect {kind: ${SKIN_BUILTIN_EFFECTS.join(" | ")}, density, speed, size (each 0.2–3, 1 = normal), reactive (true = grows as the chat's context fills)} or "none"); ` +
    `set_background (path to a ${SKIN_BACKGROUND_EXT.join("/")} file, up to 10 MB; make one with the image tool first if the user wants a generated picture); ` +
    "clear_background; apply (name, or \"none\" for the built-in look); remove. " +
    `set_background and clear_background with screen "phone" set the theme's picture for the user's paired phone instead: a TALL picture (portrait, about 9:16; ${SKIN_PHONE_BACKGROUND_EXT.join("/")}). ` +
    "The window's picture is wide, and a phone screen shows only its middle, so EVERY theme with a background gets a phone picture too, without the user asking: " +
    "right after setting the window's background, make a tall picture of the same scene and style (edit_image of the window picture asking for a tall 9:16 version, size 1024x1536, or generate_image with aspect portrait), then set it with screen \"phone\". " +
    "Colors and the moving layer are shared with the phone; only the picture differs. " +
    "set_effect_code (code) is for a moving layer none of the built-in ones covers: plain JavaScript that defines draw(ctx, s, dt), " +
    "and optionally init(s), called every frame on a cleared full-window 2D canvas. s = {w, h, t (seconds), context (0–1, how full the chat's context is, in whole percents), " +
    "tokens and maxTokens (the same as exact token counts, 0 when unknown: use tokens to react to each step), " +
    "tokensTotal (every model round of the whole app, any chat or background agent, counted since the page loaded; only goes up), " +
    "busy (the agent is working), mode (\"light\" | \"dark\"), accent, text, bg (CSS colors), density, speed, size, reactive}; dt is seconds since the last frame. " +
    "It runs in a sandbox with no network, no DOM beyond its canvas and no access to the app, so draw only. Keep it light: it runs behind text the user is reading. " +
    "For a look colors and a background cannot give (a font, stone or wooden panels, a framed message box, picture buttons, pillars), a theme has its own stylesheet: " +
    "style_guide lists the parts of the window and the rules; add_file (path, optional file_name) copies in a picture or font; set_style (code: the CSS, or path to a .css file; empty removes it) saves it, checked first. " +
    `set_overlay is for something drawn ON TOP of the panels, in one corner (a game HUD: minimap, gauges, a status plate): code is the same kind as set_effect_code's, drawn on a canvas the size of its box, ` +
    `with s also holding usage: the subscription's windows [{label, used (0–1), resetsIn (seconds)}], empty when the provider reports none. ` +
    `corner ${OVERLAY_CORNERS.join(" | ")}, width up to ${OVERLAY_MAX.width}, height up to ${OVERLAY_MAX.height}, offset_x and offset_y from the corner (default 12 and 48, clear of the title bar), ` +
    `spots: up to ${OVERLAY_MAX.spots} click areas [{x, y, w, h, action, label}] in the box, action one of ${Object.keys(OVERLAY_ACTIONS).join(", ")}; the rest of the box lets clicks through. ` +
    "Call again without code to move it or change its spots; clear_overlay takes it out. It hides while an approval card waits. " +
    "This installs on any copy of the app, packaged or not, with no change to the app's code: never use self_edit for a theme. remove_file (file_name) takes a picture or font out. " +
    `To share a theme: export (optional path; default themes/<name>${THEME_FILE_EXT} in the workspace) writes one file with everything in it, sounds included, to send with send_file; import (path to a ${THEME_FILE_EXT} file) adds one someone shared, under its own name, and turns it on unless apply:false.`,
  parameters: {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: [...ACTIONS] },
      name: { type: "string", description: "The theme's name (to create, or the theme to act on)." },
      new_name: { type: "string", description: "(save) Rename the theme." },
      colors: { type: "object", description: "(save) Hex colors: bg (behind everything), surface (panels), text, accent; and the colors of emphasis in a chat reply: bold, italic, quote, tableHeader, code. Text and the emphasis colors need bg or surface with them." },
      fit: { type: "string", enum: [...SKIN_FITS], description: "(save) How the background fills the window." },
      opacity: { type: "number", description: "(save) 0.15–1: how solid the panels are over the background." },
      blur: { type: "number", description: "(save) 0–40: background blur in px." },
      dim: { type: "number", description: "(save) 0–0.9: how far the background fades toward the base color, so text stays readable." },
      graphic: { type: "boolean", description: "(save) Show the app's own graphic (the agent figure and skyline) behind the chat, over the theme's background." },
      effect: { description: "(save) The moving layer: {kind, density, speed, size, reactive}, or \"none\"." },
      copy_of: { type: "string", description: "(save) A built-in theme to start the new theme from: its picture, colors and moving layer are copied, then the other fields given are applied." },
      apply: { type: "boolean", description: "(save) false saves without turning it on." },
      path: { type: "string", description: `(set_background) The picture or video to copy in. (add_file) A picture or font. (set_style) A .css file. (import) A ${THEME_FILE_EXT} file. (export) Where to write the theme file.` },
      screen: { type: "string", enum: ["window", "phone"], description: "(set_background, clear_background) \"phone\": the theme's tall picture for the paired phone. Default window." },
      code: { type: "string", description: "(set_effect_code, set_overlay) JavaScript defining draw(ctx, s, dt). (set_style) The stylesheet's CSS." },
      corner: { type: "string", enum: [...OVERLAY_CORNERS], description: "(set_overlay) Which corner of the window the overlay sits in." },
      width: { type: "number", description: "(set_overlay) The overlay's width in px." },
      height: { type: "number", description: "(set_overlay) The overlay's height in px." },
      offset_x: { type: "number", description: "(set_overlay) px in from the corner's side." },
      offset_y: { type: "number", description: "(set_overlay) px in from the corner's top or bottom." },
      spots: { type: "array", items: { type: "object" }, description: "(set_overlay) Click areas: [{x, y, w, h, action, label}]." },
      file_name: { type: "string", description: "(add_file) The name the stylesheet uses for the file, default the file's own. (remove_file) The file to take out." },
    },
  },
  async execute(args) {
    try {
      const result = await run(args);
      if (!result.isError && !["list", "get"].includes(String(args.action))) await broadcastSkinsChanged();
      return result;
    }
    catch (e) { return err((e as Error).message); }
  },
};
