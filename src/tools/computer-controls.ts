/**
 * The `computer` actions that see a window as its controls instead of as a
 * picture: `controls` lists the buttons, fields, links and text in a window
 * with the point to click each, `control: "<name>"` aims a click, move or
 * scroll at one by name, and `look_controls` returns the list after an
 * action in place of a screenshot.
 *
 * A screenshot is most of a drive step's cost and wait, and a click aimed
 * at pixels in one can miss; a control's name and rectangle come from the
 * app itself (ui-automation.ts). A screenshot stays the way to see what has
 * no name: images, canvases, games.
 *
 * Names and values come from other apps and pages, so a list reaches the
 * model wrapped as external content. A password field's value is never read.
 */
import type { ToolDefinition, ToolResult } from "../types.js";
import { wrapExternalContent } from "../sanitize.js";
import { listDesktopWindows } from "./desktop-windows-win.js";
import { nameRanker, windowNamed } from "./computer-windows.js";
import { readControls, type UiControl, type UiWindowRead } from "./ui-automation.js";

/** At most this many controls in a list the model reads. */
export const LISTED_CONTROLS_MAX = 150;
/** At most this many candidates named when a name fits several. */
const CANDIDATES_MAX = 8;
/** Kinds a person acts on: preferred over plain text with the same name. */
const ACTIONABLE = new Set(["button", "checkbox", "combobox", "edit", "link", "listitem", "menu", "menuitem", "radio", "slider", "spinner", "tab", "treeitem", "dataitem", "splitbutton", "header"]);

const WINDOWS_ONLY: ToolResult = {
  content: "Reading a window's controls works on Windows only.",
  isError: true,
  status: "blocked",
  metadata: { layer: "input-driver", recovery: "Take a screenshot (look:true) and aim by pixels." },
};

export function centre(c: UiControl): { x: number; y: number } {
  return { x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2) };
}

/** Plain text that only repeats a control beside it ("ROOM" the text and
 *  "ROOM" the link) adds a line and nothing else. */
function echoes(text: UiControl, all: readonly UiControl[]): boolean {
  if (text.type !== "text") return false;
  const p = centre(text);
  return all.some((c) => c !== text && ACTIONABLE.has(c.type) && c.name === text.name
    && p.x >= c.x && p.x <= c.x + c.width && p.y >= c.y - c.height && p.y <= c.y + 2 * c.height);
}

function controlLine(c: UiControl): string {
  const p = centre(c);
  const value = c.value !== undefined ? ` = ${JSON.stringify(c.value)}` : "";
  const marks = [c.focused ? "focused" : "", c.enabled ? "" : "disabled"].filter(Boolean);
  return `${c.type} ${JSON.stringify(c.name)}${value} at (${p.x}, ${p.y})${marks.length ? ` [${marks.join(", ")}]` : ""}`;
}

/** A read as the model sees it: the window, then one control a line. */
export function controlsText(read: UiWindowRead): string {
  const shown = read.controls.filter((c) => !echoes(c, read.controls));
  if (shown.length === 0) {
    return `${JSON.stringify(read.title)} lists no controls (a canvas, a game or a window that doesn't describe itself): take a screenshot.`;
  }
  const lines = shown.slice(0, LISTED_CONTROLS_MAX).map(controlLine);
  const more = shown.length > LISTED_CONTROLS_MAX || read.truncated ? "\n…more below; scroll or name one to aim at it." : "";
  return `Controls in ${JSON.stringify(read.title)} (points are desktop pixels; pass control:"<name>" to click one):\n${lines.join("\n")}${more}`;
}

/** The list as it reaches the model: external content, wrapped. */
export function wrappedControls(read: UiWindowRead): string {
  return wrapExternalContent(controlsText(read), "desktop controls", { window: read.title.slice(0, 80) });
}

export type ControlMatch = { control: UiControl } | { candidates: UiControl[] } | { none: true };

/**
 * The control `name` means. The best-ranked name wins (nameRanker); among
 * those, a kind a person acts on beats plain text. More than one left with
 * different places is a question, not a guess.
 */
export function controlNamed(controls: readonly UiControl[], name: string): ControlMatch {
  const rank = nameRanker(name);
  if (!rank) return { none: true };
  const scored = controls.map((c) => ({ c, r: Math.min(rank(c.name), c.value ? rank(c.value) + 1 : 3) })).filter((s) => s.r < 3);
  if (scored.length === 0) return { none: true };
  const best = Math.min(...scored.map((s) => s.r));
  let top = scored.filter((s) => s.r === best).map((s) => s.c);
  if (top.some((c) => ACTIONABLE.has(c.type))) top = top.filter((c) => ACTIONABLE.has(c.type));
  const places = new Set(top.map((c) => `${centre(c).x},${centre(c).y}`));
  return places.size === 1 ? { control: top[0] } : { candidates: top.slice(0, CANDIDATES_MAX) };
}

/** Read a window's controls: the one `windowName` names, else the front one. */
async function readNamed(windowName: unknown): Promise<UiWindowRead | null | "no-window"> {
  const name = String(windowName ?? "").trim();
  if (!name) return readControls();
  const win = windowNamed(listDesktopWindows() ?? [], name);
  return win ? readControls(win.id) : "no-window";
}

export const controlsTool: ToolDefinition = {
  name: "computer_controls",
  description: "List the controls in the front window (or the window `name` names): buttons, fields, links and text, each with the point to click.",
  parameters: { type: "object", properties: { name: { type: "string", description: "A word of the window's title (default: the front window)" } }, required: [] },
  async execute(args) {
    if (process.platform !== "win32") return WINDOWS_ONLY;
    const read = await readNamed(args.name);
    if (read === "no-window") return { content: `No open window matches ${JSON.stringify(String(args.name))}. List them with action:"windows".`, isError: true };
    if (!read) return { content: "The front window's controls could not be read. Take a screenshot instead.", isError: true };
    return { content: wrappedControls(read) };
  },
};

/**
 * Wrap a pointing action so `control: "<name>"` stands for its x/y: the front
 * window is read fresh and the named control's centre is where it points.
 */
export function aimed(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    async execute(args, signal) {
      const name = typeof args.control === "string" ? args.control.trim() : "";
      if (!name) return tool.execute(args, signal);
      if (process.platform !== "win32") return WINDOWS_ONLY;
      const read = await readControls();
      if (!read) return { content: "The front window's controls could not be read. Aim with x/y from a screenshot.", isError: true };
      const match = controlNamed(read.controls, name);
      if ("none" in match) {
        return { content: `No control in ${JSON.stringify(read.title)} is called ${JSON.stringify(name)}.\n${wrappedControls(read)}`, isError: true };
      }
      if ("candidates" in match) {
        const lines = match.candidates.map(controlLine).join("\n");
        return { content: wrapExternalContent(`${JSON.stringify(name)} fits more than one control; aim with the x/y of the one you mean:\n${lines}`, "desktop controls"), isError: true };
      }
      const p = centre(match.control);
      const { space: _space, control: _control, ...rest } = args;
      const result = await tool.execute({ ...rest, x: p.x, y: p.y }, signal);
      return result.isError ? result : { ...result, content: `${result.content} (${match.control.type} ${JSON.stringify(match.control.name)})` };
    },
  };
}

/** The line a look_controls result carries: the front window's controls, or why not. */
export async function lookControlsText(): Promise<string> {
  try {
    const read = await readControls();
    return read ? wrappedControls(read) : "The controls after it could not be read. Take a screenshot.";
  } catch (e) {
    return `The controls after it could not be read: ${(e as Error).message}. Take a screenshot.`;
  }
}
