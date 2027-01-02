// The `computer` tool family — OS-level mouse + keyboard control so the agent
// can drive ANY app on the user's desktop (their real browser, native apps),
// not just the Playwright browser. Pairs with screen_capture: screenshot to
// SEE, then move/click/type to ACT.
//
// Actuation lives in input-driver.ts (nut.js). These are the model-facing tool
// definitions; collapseFamily() folds them into a single `computer` tool with
// an `action` enum (same convention as spreadsheet/protocol) so the family
// costs one schema in the per-turn window.
//
// Gating is NOT here: the off-by-default kill-switch is enforced pre-dispatch
// (tool-policy enableComputerControl) and the macOS Accessibility grant is
// enforced in the driver. These tools just validate args and call the driver.

import type { ToolDefinition, ToolResult } from "../types.js";
import { collapseFamily } from "./shared/collapse-family.js";
import { withControlGlow } from "./computer-control-glow.js";
import { framed } from "./computer-look.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { isDriveTurn } from "../drive-mode/turn-surface.js";
import { openAppTool, switchToTool, waitTool, windowsTool } from "./computer-windows.js";
import { aimed, controlsTool } from "./computer-controls.js";
import { zoomTool } from "./computer-zoom.js";
import { MAX_HOLD_MS } from "../browser/key-press.js";
import { OwnWindowError } from "./own-windows.js";
import { SEQUENCE_STEPS_SCHEMA, sequenceTool } from "./key-sequence.js";
import {
  clickMouse, dragMouse, getMousePosition, getScreenGeometry, moveMouse, pressKeys, scroll, typeOnDesktop,
  InputAbortError, InputPermissionError, InputUnsupportedError, USER_SPOKE,
  type MouseButton,
} from "./input-driver.js";

const BUTTONS = ["left", "right", "middle"] as const;

/** Does the cursor glide to its target? Not in a drive chat, which is
 *  watched for results and pays for every glide in waiting (drive-mode/). */
function glides(args: Record<string, unknown>): boolean {
  return !isDriveTurn(sessionIdOf(args));
}

function asButton(v: unknown): MouseButton {
  const s = String(v ?? "left").toLowerCase();
  return (BUTTONS as readonly string[]).includes(s) ? (s as MouseButton) : "left";
}

// Map driver errors to the right ToolResult shape. A missing OS permission or
// unsupported platform is `blocked` (retrying the same call WILL fail — the
// model should surface it / pivot), not a plain error.
function fail(e: unknown, signal?: AbortSignal): ToolResult {
  if (e instanceof OwnWindowError) return e.result;
  if (e instanceof InputPermissionError) {
    return {
      content: e.message,
      isError: true,
      status: "blocked",
      metadata: { layer: "input-driver", recovery: "Enable \"Local Agent X\" in System Settings → Privacy & Security → Accessibility, then QUIT AND REOPEN the app (macOS only applies it on restart). Tell the user both steps — granting alone won't work until they restart." },
    };
  }
  if (e instanceof InputUnsupportedError) {
    return {
      content: e.message,
      isError: true,
      status: "blocked",
      metadata: { layer: "input-driver", recovery: "This computer cannot be driven directly. Use the browser tool for web pages and the file tools for files, and tell the user which steps they need to do by hand." },
    };
  }
  if (e instanceof InputAbortError) {
    return signal?.reason === USER_SPOKE
      ? { content: "Stopped partway: the user spoke while this action ran. Check the screen if it matters, and do what they said.", isError: true }
      : { content: "Input action stopped.", isError: true };
  }
  return { content: `Computer action failed: ${(e as Error).message}`, isError: true };
}

/** A tool whose driver errors reach the model as this family's own do. */
function guarded(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    async execute(args, signal) {
      try { return await tool.execute(args, signal); } catch (e) { return fail(e, signal); }
    },
  };
}

/** A tool that drives input: the glow is on while it runs. */
function glowing(tool: ToolDefinition): ToolDefinition {
  return { ...tool, execute: (args, signal) => withControlGlow(() => tool.execute(args, signal)) };
}

const moveTool: ToolDefinition = {
  name: "computer_move",
  description:
    "Move the mouse cursor to absolute screen coordinates. (x, y) are pixels across the whole virtual desktop, " +
    "from the primary display's top-left origin — a secondary monitor sits at an offset (often negative) that " +
    "screen_size reports. Take a screen_capture first to see where things are before moving.",
  parameters: {
    type: "object",
    properties: {
      x: { type: "number", description: "Target X in pixels from the left edge" },
      y: { type: "number", description: "Target Y in pixels from the top edge" },
    },
    required: ["x", "y"],
  },
  async execute(args, signal) {
    try {
      const x = Number(args.x), y = Number(args.y);
      await withControlGlow(() => moveMouse(x, y, signal, glides(args)));
      return { content: `Moved cursor to (${x}, ${y}).` };
    } catch (e) { return fail(e, signal); }
  },
};

const clickTool: ToolDefinition = {
  name: "computer_click",
  description:
    "Click the mouse. Optionally pass (x, y) to move there first, then click; omit them to click at the " +
    "current cursor position. button defaults to left; set double:true for a double-click.",
  parameters: {
    type: "object",
    properties: {
      x: { type: "number", description: "Optional X to move to before clicking" },
      y: { type: "number", description: "Optional Y to move to before clicking" },
      button: { type: "string", enum: [...BUTTONS], description: "Mouse button (default: left)" },
      double: { type: "boolean", description: "Double-click instead of single (default: false)" },
    },
    required: [],
  },
  async execute(args, signal) {
    try {
      const x = args.x != null ? Number(args.x) : undefined;
      const y = args.y != null ? Number(args.y) : undefined;
      const button = asButton(args.button);
      const double = Boolean(args.double);
      await withControlGlow(() => clickMouse({ x, y, button, double, glide: glides(args) }, signal));
      const at = x != null && y != null ? ` at (${x}, ${y})` : "";
      return { content: `${double ? "Double-" : ""}${button}-clicked${at}.` };
    } catch (e) { return fail(e, signal); }
  },
};

const dragTool: ToolDefinition = {
  name: "computer_drag",
  description:
    "Press-drag-release from one point to another (holding a mouse button). Use for moving items, " +
    "selecting text/regions, or drawing. Coordinates are absolute pixels from the top-left.",
  parameters: {
    type: "object",
    properties: {
      from_x: { type: "number", description: "Start X" },
      from_y: { type: "number", description: "Start Y" },
      to_x: { type: "number", description: "End X" },
      to_y: { type: "number", description: "End Y" },
      button: { type: "string", enum: [...BUTTONS], description: "Button to hold during the drag (default: left)" },
    },
    required: ["from_x", "from_y", "to_x", "to_y"],
  },
  async execute(args, signal) {
    try {
      const from = { x: Number(args.from_x), y: Number(args.from_y) };
      const to = { x: Number(args.to_x), y: Number(args.to_y) };
      await withControlGlow(() => dragMouse(from, to, asButton(args.button), signal));
      return { content: `Dragged from (${from.x}, ${from.y}) to (${to.x}, ${to.y}).` };
    } catch (e) { return fail(e, signal); }
  },
};

const typeTool: ToolDefinition = {
  name: "computer_type",
  description:
    "Type a string of text into whatever app/field currently has focus, as real keystrokes (Unicode " +
    "supported). Use this for entering text, NOT for shortcuts — use press for chords like Cmd+S.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "The text to type" },
    },
    required: ["text"],
  },
  async execute(args, signal) {
    try {
      const text = String(args.text ?? "");
      await withControlGlow(() => typeOnDesktop(text, signal));
      return { content: `Typed ${text.length} character${text.length === 1 ? "" : "s"}.` };
    } catch (e) { return fail(e, signal); }
  },
};

const pressTool: ToolDefinition = {
  name: "computer_press",
  description:
    "Press one or more keys together as a chord (e.g. [\"cmd\",\"s\"] to save, [\"cmd\",\"space\"] for Spotlight, " +
    "[\"enter\"], [\"tab\"], [\"cmd\",\"shift\",\"t\"]). On Windows use \"ctrl\" where macOS uses \"cmd\", and \"win\" " +
    "for the Windows key ([\"win\",\"r\"] opens Run). For repeated " +
    "taps call press multiple times. hold_ms keeps the keys down that long, at most 5000: a game that moves while " +
    "a key is held ([\"right\"] with hold_ms 1500 walks right; [\"right\",\"space\"] runs and jumps). " +
    "Valid keys: letters, digits, f1-f12, ctrl/alt/shift, cmd (macOS), win (Windows), enter, tab, esc, " +
    "space, backspace, delete, arrows, home, end, pageup, pagedown.",
  parameters: {
    type: "object",
    properties: {
      keys: { type: "array", items: { type: "string" }, description: "Keys to press together as one chord" },
      hold_ms: { type: "number", description: "Milliseconds to hold the keys down before releasing, at most 5000 (default: a tap)" },
    },
    required: ["keys"],
  },
  async execute(args, signal) {
    try {
      const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
      if (keys.length === 0) return { content: "No keys given to press.", isError: true };
      const hold = holdOf(args.hold_ms);
      if (typeof hold === "string") return { content: hold, isError: true };
      await withControlGlow(() => pressKeys(keys, signal, hold));
      return { content: hold ? `Held ${keys.join("+")} for ${hold} ms.` : `Pressed ${keys.join("+")}.` };
    } catch (e) { return fail(e, signal); }
  },
};

/** A press's hold in ms (0 for a tap), or why it is refused. */
export function holdOf(v: unknown): number | string {
  if (v == null) return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return "hold_ms must be a number of milliseconds, 0 or more.";
  if (n > MAX_HOLD_MS) return `hold_ms is at most ${MAX_HOLD_MS}; hold longer by pressing again.`;
  return Math.round(n);
}

const scrollTool: ToolDefinition = {
  name: "computer_scroll",
  description:
    "Scroll the mouse wheel by ticks: dy > 0 scrolls down, dy < 0 up; dx > 0 right, dx < 0 left. Pass (x, y) " +
    "to move over the thing to scroll first; omit them to scroll where the cursor is.",
  parameters: {
    type: "object",
    properties: {
      dx: { type: "number", description: "Horizontal ticks (+ right, - left)" },
      dy: { type: "number", description: "Vertical ticks (+ down, - up)" },
      x: { type: "number", description: "Optional X to move to before scrolling" },
      y: { type: "number", description: "Optional Y to move to before scrolling" },
    },
    required: [],
  },
  async execute(args, signal) {
    try {
      const dx = Math.trunc(Number(args.dx) || 0), dy = Math.trunc(Number(args.dy) || 0);
      if (dx === 0 && dy === 0) return { content: "Nothing to scroll: give dx or dy.", isError: true };
      const x = args.x != null ? Number(args.x) : undefined;
      const y = args.y != null ? Number(args.y) : undefined;
      await withControlGlow(async () => {
        if (x != null && y != null) await moveMouse(x, y, signal);
        await scroll(dx, dy, signal);
      });
      return { content: `Scrolled ${dy !== 0 ? `${Math.abs(dy)} ${dy > 0 ? "down" : "up"}` : ""}${dx !== 0 && dy !== 0 ? ", " : ""}${dx !== 0 ? `${Math.abs(dx)} ${dx > 0 ? "right" : "left"}` : ""}.` };
    } catch (e) { return fail(e, signal); }
  },
};

const positionTool: ToolDefinition = {
  name: "computer_position",
  description: "Get the current mouse cursor position (x, y) in screen pixels. Reads only — no permission needed.",
  parameters: { type: "object", properties: {}, required: [] },
  async execute() {
    try {
      const { x, y } = await getMousePosition();
      return { content: `Cursor is at (${x}, ${y}).` };
    } catch (e) { return fail(e); }
  },
};

const screenSizeTool: ToolDefinition = {
  name: "computer_screen_size",
  description:
    "Get the display layout in the SAME pixel space move/click/drag use. Call this BEFORE centering or any " +
    "absolute positioning — NEVER assume 1920x1080; Retina/scaled displays differ and guessing puts the cursor " +
    "in the wrong place. On MULTI-MONITOR setups this returns every monitor's rect: a secondary monitor sits at " +
    "an OFFSET (often NEGATIVE x/y) from the primary's top-left origin, and those offsets are exactly what " +
    "move/click expect. When you screen_capture monitor N and see a target, add that monitor's (x,y) offset to " +
    "the in-image coordinates before moving.",
  parameters: { type: "object", properties: {}, required: [] },
  async execute() {
    try {
      const geo = await getScreenGeometry();
      const p = geo.primary;
      if (geo.monitors.length <= 1) {
        return { content: `Screen is ${p.width}x${p.height}px. Center is (${Math.round(p.x + p.width / 2)}, ${Math.round(p.y + p.height / 2)}).` };
      }
      const lines = geo.monitors
        .map((m) => `  monitor ${m.index}${m.primary ? " (primary)" : ""}: ${m.width}x${m.height} at top-left (${m.x}, ${m.y}), center (${Math.round(m.x + m.width / 2)}, ${Math.round(m.y + m.height / 2)})`)
        .join("\n");
      const v = geo.virtual;
      return {
        content:
          `${geo.monitors.length} monitors. Coordinates are absolute across the whole virtual desktop ` +
          `(bounds ${v.width}x${v.height}, top-left (${v.x}, ${v.y})). Secondary monitors are offset from the ` +
          `primary — use each monitor's own top-left when aiming there:\n${lines}`,
      };
    } catch (e) { return fail(e); }
  },
};

export const computerTool: ToolDefinition = collapseFamily({
  name: "computer",
  intro:
    "Control the real mouse and keyboard to operate ANY app on the user's desktop (their browser, native " +
    "apps, the OS itself) — not just the in-app browser. Workflow: screen_capture to SEE the screen, then " +
    "move/click/type/press to ACT, then screen_capture again to verify. Coordinates are absolute pixels across " +
    "the whole virtual desktop — before giving absolute desktop pixels, call action:'screen_size' to get the real " +
    "dimensions, per-monitor layout, and center; NEVER assume 1920x1080 (Retina/scaled displays differ, and guessing " +
    "lands the cursor wrong). Opening an app, typing, pressing keys, control:'<name>' and space:'screenshot' need no " +
    "screen_size. " +
    "MULTI-MONITOR: a second monitor is offset (often NEGATIVE x/y) from the primary; add that monitor's top-left " +
    "offset (from screen_size) to what you see in its screenshot before moving/clicking. " +
    "To open an app use action:'open_app' (it switches to the app if it is already open), to go to an open " +
    "window action:'switch_to', and action:'wait' to let something load: one step each, where keys and clicks take several. " +
    "On Windows, action:'controls' lists the front window's buttons, fields and links by name, and control:'<name>' on " +
    "click/move/scroll aims at one, with no screenshot needed; look_controls:true returns that list after an action. " +
    "action:'zoom' (x, y to to_x, to_y) shows part of the screen at full resolution: zoom before placing something " +
    "small, then aim in the zoomed image with space:'screenshot'. " +
    "action:'sequence' plays timed key steps in one call (hold right 1200 ms, jump at 400 ms) for games; " +
    "until:'still' or until:'changes' (with an area) on sequence or wait stops it the moment that happens. " +
    "A sequence or held press at least twice as long as you take to answer hands its result and look back before " +
    "it ends, while it keeps going, so you plan the next action while it plays; that one starts the moment it " +
    "ends. A shorter one plays to its end, and its look shows how it ended. " +
    "Simpler: pass space:'screenshot' and give the pixel position of what you SEE in your last screenshot; it " +
    "is mapped to the desktop for you (scale and monitor offset included). Pass look:true on an action to get " +
    "the screen back as it is after that action, instead of a separate screen_capture. " +
    "Clicks and keys on Local Agent X's own windows are refused: only the user presses there. " +
    "For web pages where you have a snapshot with refs, prefer the " +
    "`browser` tool — it's more precise than coordinate clicks. " +
    "While this session has a live in-app browser view open, coordinate actions (move/click/drag) WITHOUT " +
    "target:'os-desktop' are DENIED: the in-app page must be driven with `browser` refs, never with pixels " +
    "guessed off a monitor capture. Pass target:'os-desktop' only when operating a DIFFERENT desktop app.",
  actions: {
    screen_size: screenSizeTool,
    move: framed(aimed(moveTool)),
    click: framed(aimed(clickTool)),
    drag: framed(dragTool),
    type: framed(typeTool),
    press: framed(pressTool),
    sequence: framed(guarded(sequenceTool)),
    scroll: framed(aimed(scrollTool)),
    position: positionTool,
    windows: guarded(windowsTool),
    controls: guarded(controlsTool),
    zoom: framed(guarded(zoomTool)),
    switch_to: framed(guarded(glowing(switchToTool))),
    open_app: framed(guarded(glowing(openAppTool))),
    wait: framed(guarded(waitTool)),
  },
  properties: {
    x: { type: "number", description: "X in pixels from the left (move/click)" },
    y: { type: "number", description: "Y in pixels from the top (move/click)" },
    button: { type: "string", enum: [...BUTTONS], description: "Mouse button (click/drag; default left)" },
    double: { type: "boolean", description: "Double-click (click)" },
    from_x: { type: "number", description: "Drag start X" },
    from_y: { type: "number", description: "Drag start Y" },
    to_x: { type: "number", description: "Drag end X; the zoom area's right edge" },
    to_y: { type: "number", description: "Drag end Y; the zoom area's bottom edge" },
    text: { type: "string", description: "Text to type (type)" },
    keys: { type: "array", items: { type: "string" }, description: "Keys to press together (press)" },
    hold_ms: { type: "number", description: "Hold the keys down this many milliseconds, at most 5000, for a game that moves while a key is held (press; default a tap)" },
    steps: SEQUENCE_STEPS_SCHEMA,
    until: { type: "string", enum: ["none", "changes", "still"], description: "'none' (the default): run it all. 'changes': stop early when the area x, y to to_x, to_y changes. 'still': stop early when the screen holds still for still_ms (sequence, wait)" },
    still_ms: { type: "number", description: "How long the screen must hold still for until:'still', 50-5000 (default 300)" },
    dx: { type: "number", description: "Horizontal scroll ticks, + right (scroll)" },
    dy: { type: "number", description: "Vertical scroll ticks, + down (scroll)" },
    name: { type: "string", description: "The app's name (open_app), or a word of a window's title (switch_to, controls)" },
    control: { type: "string", description: "A control's name from action:'controls', in place of x/y (click/move/scroll; Windows)" },
    ms: { type: "number", description: "Milliseconds to wait, at most 10000 (wait)" },
    space: {
      type: "string",
      enum: ["desktop", "screenshot"],
      description: "What x/y (and drag points) are measured in: 'desktop' (default) absolute desktop pixels; " +
        "'screenshot' pixels in your last screenshot, mapped to the desktop for you.",
    },
    look: { type: "boolean", description: "Return a screenshot of the screen after the action (move/click/drag/type/press/scroll/switch_to/open_app/wait)." },
    look_controls: { type: "boolean", description: "Return the front window's controls after the action instead of a screenshot (Windows)." },
    commits: { type: "string", description: "On a step that sends, buys, pays, orders, posts or deletes: what it does, in a few words (\"send the email to Sam\"). The user may be asked to confirm first." },
    target: {
      type: "string",
      enum: ["os-desktop"],
      description:
        "Explicit override required for coordinate actions (move/click/drag) while this session has a live " +
        "in-app browser view: without it those are denied (drive the in-app page with `browser` refs instead). " +
        "Pass 'os-desktop' ONLY when operating another desktop app — never to click on the in-app browser pane.",
    },
  },
});
