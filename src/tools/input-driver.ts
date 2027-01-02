// OS-level mouse + keyboard actuation via nut.js (@nut-tree-fork/nut-js).
//
// Runs IN the server process — the same place screen_capture spawns ffmpeg —
// NOT Electron main. nut.js ships prebuilt N-API binaries per platform
// (libnut-darwin/-win32), so there's no node-gyp/Xcode/VS build step; it
// installs like any other dep and loads under the system Node the desktop
// spawns the server with (see desktop/src/server-process.ts).
//
// nut.js is imported LAZILY (await import) so the native addon — and its macOS
// "wants accessibility access" warning — only load the first time the agent
// actually drives input, never at server boot.
//
// This module does NOT decide whether input control is ALLOWED: the off-by-
// default kill-switch lives in tool-policy (pre-dispatch) and the OS grant in
// System Settings. The driver only (a) refuses on an unsupported OS, (b)
// refuses when the macOS Accessibility grant is missing — so an ungranted call
// fails loud instead of silently doing nothing — (c) honors the run
// AbortSignal so the panic hotkey can halt an in-flight action, and (d) keeps
// the model's presses off Agent X's own windows (own-windows.ts), asked here
// because only here is it known where the press lands. Every press is taken for
// the model's unless the caller says it is the owner's.

import { createLogger } from "../logger.js";
import { sleep } from "../util/time.js";
import { refuseKeysToOwnWindow, refusePressOnOwnWindow, OwnWindowError, type PressedBy } from "./own-windows.js";

const logger = createLogger("tools.input");

export type MouseButton = "left" | "right" | "middle";

// nut.js handle, loaded + configured once on first use.
let _nut: typeof import("@nut-tree-fork/nut-js") | null = null;

async function nut(): Promise<typeof import("@nut-tree-fork/nut-js")> {
  if (_nut) return _nut;
  const mod = await import("@nut-tree-fork/nut-js");
  // Fluid-but-reliable defaults: a smooth glide (not an instant teleport,
  // which looks jarring and can drop hover/drag targets) plus a small inter-
  // action delay so fast key/click bursts aren't swallowed by the target app.
  mod.mouse.config.mouseSpeed = 1200; // px/sec
  mod.mouse.config.autoDelayMs = 30;
  mod.keyboard.config.autoDelayMs = 6;
  _nut = mod;
  return mod;
}

/** The abort reason when the user's own words stopped an action
 *  (drive-mode/barge-in.ts), not a stop of the turn. */
export const USER_SPOKE = "user-spoke";

export class InputAbortError extends Error {
  constructor() { super("Input action aborted by stop request."); this.name = "InputAbortError"; }
}
export class InputPermissionError extends Error {
  constructor(message: string) { super(message); this.name = "InputPermissionError"; }
}
export class InputUnsupportedError extends Error {
  constructor() { super("Computer control is only supported on macOS and Windows."); this.name = "InputUnsupportedError"; }
}

/** Whether the input library's native addon may load on this OS. Elsewhere
 *  (Linux, a headless CI runner) loading it can end the process outright,
 *  which no try/catch around the import survives. */
export function inputPlatformSupported(): boolean {
  return process.platform === "darwin" || process.platform === "win32";
}

function assertSupportedOS(): void {
  if (!inputPlatformSupported()) throw new InputUnsupportedError();
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new InputAbortError();
}

// macOS gates SYNTHETIC input behind the Accessibility (TCC) permission, and
// that grant attaches to whichever process posts the event (here: the server's
// `node`). We read the status via the node-mac-permissions helper bundled with
// nut.js. Windows synthesizes input through SendInput with no permission gate,
// so the preflight is darwin-only and returns "authorized" elsewhere.
export type InputPermission = "authorized" | "denied" | "not-determined" | "unsupported";

export async function inputPermissionStatus(): Promise<InputPermission> {
  if (process.platform === "win32") return "authorized"; // no per-app gate
  if (process.platform !== "darwin") return "unsupported";
  try {
    const { createRequire } = await import("node:module");
    const require = createRequire(import.meta.url);
    const perms = require("@nut-tree-fork/node-mac-permissions");
    const status = String(perms.getAuthStatus("accessibility"));
    if (status === "authorized") return "authorized";
    if (status === "denied" || status === "restricted") return "denied";
    return "not-determined";
  } catch (e) {
    logger.warn(`[input] accessibility status check failed: ${(e as Error).message}`);
    return "not-determined";
  }
}

async function assertPermission(): Promise<void> {
  const status = await inputPermissionStatus();
  if (status !== "authorized") {
    throw new InputPermissionError(
      "macOS hasn't granted Accessibility to Local Agent X (or it was granted while the app " +
      "was already running). Enable \"Local Agent X\" in System Settings → Privacy & Security → " +
      "Accessibility, then QUIT AND REOPEN the app — macOS only applies the permission on restart.",
    );
  }
}

function toButton(mod: typeof import("@nut-tree-fork/nut-js"), button: MouseButton) {
  const { Button } = mod;
  return button === "right" ? Button.RIGHT : button === "middle" ? Button.MIDDLE : Button.LEFT;
}

// Reading the cursor needs no Accessibility grant (it doesn't post an event),
// so this is the one action without a permission preflight.
export async function getMousePosition(): Promise<{ x: number; y: number }> {
  assertSupportedOS();
  const { mouse } = await nut();
  const p = await mouse.getPosition();
  return { x: p.x, y: p.y };
}

// Screen size in the SAME coordinate space move/click/drag use (nut.js/libnut),
// so the agent centers/positions correctly instead of assuming 1920x1080. Pure
// geometry query — no Screen-Recording grant needed. PRIMARY monitor only — for
// the full multi-monitor layout use getScreenGeometry().
export async function getScreenSize(): Promise<{ width: number; height: number }> {
  assertSupportedOS();
  const { screen } = await nut();
  return { width: await screen.width(), height: await screen.height() };
}

export type MonitorRect = { index: number; x: number; y: number; width: number; height: number; primary: boolean };
export type ScreenGeometry = {
  /** Bounding box of the whole virtual desktop, in the SAME absolute coord
   *  space move/click/drag write into. Secondary monitors can sit at negative
   *  x/y relative to the primary's top-left origin. */
  virtual: { x: number; y: number; width: number; height: number };
  monitors: MonitorRect[];
  primary: MonitorRect;
};

// The multi-monitor layout the agent must aim with. nut.js move/click/drag write
// VIRTUAL-DESKTOP absolute coordinates on Windows (libnut SetMousePos), the SAME
// space screen_capture's gdigrab and listMonitors() report — so a button the
// agent SEES at (x,y) on a screenshot of monitor 2 is reachable by moving to that
// exact (x,y), even when x/y are negative. getScreenSize() alone reports only the
// primary monitor's size with a (0,0) origin, so the agent aiming at a second
// monitor landed the cursor on the primary. This reconciles the two.
//
// Canonical source: listMonitors() in screen-capture.ts (the same enumerator the
// phone remote-control and gdigrab capture paths use). We do NOT re-enumerate.
// macOS: listMonitors() has no native impl (bogus 1920x1080 fallback), so there
// use nut.js's real primary size — avfoundation captures only the primary anyway.
export async function getScreenGeometry(): Promise<ScreenGeometry> {
  assertSupportedOS();
  if (process.platform === "win32") {
    const { listMonitors } = await import("../screen-capture.js");
    const raw = listMonitors();
    const monitors: MonitorRect[] = raw.map((m) => ({
      index: m.index, x: m.x, y: m.y, width: m.width, height: m.height, primary: m.primary,
    }));
    const primary = monitors.find((m) => m.primary) ?? monitors[0];
    const minX = Math.min(...monitors.map((m) => m.x));
    const minY = Math.min(...monitors.map((m) => m.y));
    const maxX = Math.max(...monitors.map((m) => m.x + m.width));
    const maxY = Math.max(...monitors.map((m) => m.y + m.height));
    return {
      virtual: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
      monitors,
      primary,
    };
  }
  // macOS/Linux: single primary from nut.js's real point space.
  const { width, height } = await getScreenSize();
  const primary: MonitorRect = { index: 0, x: 0, y: 0, width, height, primary: true };
  return { virtual: { x: 0, y: 0, width, height }, monitors: [primary], primary };
}

/** `glide: false` puts the cursor there at once: drive mode's, where the
 *  user watches the result, not the cursor, and a 1,000 px glide at 1,200
 *  px/s was most of a second (drive-mode/). */
export async function moveMouse(x: number, y: number, signal?: AbortSignal, glide = true): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const mod = await nut();
  if (glide) await mod.mouse.move(mod.straightTo(new mod.Point(x, y)));
  else await mod.mouse.setPosition(new mod.Point(x, y));
}

// Instant cursor placement (no glide) — the right primitive for live remote
// control, where the cursor must track the finger 1:1. moveMouse() glides, which
// is good for the agent but lags a high-frequency input stream.
export async function setMousePosition(x: number, y: number, signal?: AbortSignal): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const mod = await nut();
  await mod.mouse.setPosition(new mod.Point(x, y));
}

export async function clickMouse(
  opts: { x?: number; y?: number; button?: MouseButton; double?: boolean; glide?: boolean; by?: PressedBy },
  signal?: AbortSignal,
): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const mod = await nut();
  if (opts.x != null && opts.y != null) {
    // The input library's per-action pause (autoDelayMs) follows a placement
    // too, so the target sees the pointer arrive before the click.
    if (opts.glide === false) await mod.mouse.setPosition(new mod.Point(opts.x, opts.y));
    else await mod.mouse.move(mod.straightTo(new mod.Point(opts.x, opts.y)));
  }
  checkAbort(signal);
  const button = toButton(mod, opts.button ?? "left");
  if (opts.by === "owner") {
    if (opts.double) await mod.mouse.doubleClick(button);
    else await mod.mouse.click(button);
    return;
  }
  // A double-click is two clicks, as the library's own is, each asked about: the
  // first can close the window that covered Agent X. Far closer together than
  // the shortest double-click time Windows and the Mac can be set to (200 ms).
  for (let n = 0; n < (opts.double ? 2 : 1); n++) {
    await pressOnceAllowed(mod.mouse, () => refusePressHere(mod), () => mod.mouse.click(button), signal)
      .catch((e) => { throw n > 0 && e instanceof OwnWindowError ? e.after("The first click of the two was made.") : e; });
  }
}

/** Where the pointer is, not where it was sent: a press lands there. */
async function refusePressHere(mod: typeof import("@nut-tree-fork/nut-js")): Promise<void> {
  await refusePressOnOwnWindow(await mod.mouse.getPosition());
}

/** Ask, then press at once. The input library waits before each action, time
 *  enough for another window to come up under the press, so its wait is taken
 *  before asking and not again after. */
async function pressOnceAllowed(
  device: { config: { autoDelayMs: number } },
  ask: () => Promise<void>,
  press: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  const wait = device.config.autoDelayMs;
  await sleep(wait, signal);
  checkAbort(signal);
  await ask();
  checkAbort(signal);
  device.config.autoDelayMs = 0; // read as the action starts, so it is put back at once
  let pressing: Promise<unknown>;
  try { pressing = press(); } finally { device.config.autoDelayMs = wait; }
  await pressing;
}

export async function dragMouse(
  from: { x: number; y: number },
  to: { x: number; y: number },
  button: MouseButton,
  signal?: AbortSignal,
): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const mod = await nut();
  const btn = toButton(mod, button);
  await refusePressOnOwnWindow(to); // what is dragged is dropped there
  await mod.mouse.setPosition(new mod.Point(from.x, from.y));
  await pressOnceAllowed(mod.mouse, () => refusePressHere(mod), () => mod.mouse.pressButton(btn), signal);
  try {
    await mod.mouse.move(mod.straightTo(new mod.Point(to.x, to.y)));
  } finally {
    // Always release the button — a thrown abort mid-drag must not leave the
    // mouse button stuck down.
    await mod.mouse.releaseButton(btn);
  }
}

// Press (and hold) / release a button at the current cursor position — the
// brackets of an interactive drag the screen-stream remote-control drives. The
// agent's drag uses dragMouse() (a single glide); the phone needs press/move/
// release split so a finger-drag follows the path. Only the owner's lane uses
// them, so they ask nothing about whose window is there.
export async function pressButton(button: MouseButton, signal?: AbortSignal): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const mod = await nut();
  await mod.mouse.pressButton(toButton(mod, button));
}

export async function releaseButton(button: MouseButton, signal?: AbortSignal): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const mod = await nut();
  await mod.mouse.releaseButton(toButton(mod, button));
}

// Scroll by tick counts: +dy scrolls down, +dx scrolls right (screen-space, the
// direction the content moves under a wheel). Zero deltas are no-ops.
export async function scroll(dx: number, dy: number, signal?: AbortSignal): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const { mouse } = await nut();
  if (dy > 0) await mouse.scrollDown(dy);
  else if (dy < 0) await mouse.scrollUp(-dy);
  checkAbort(signal);
  if (dx > 0) await mouse.scrollRight(dx);
  else if (dx < 0) await mouse.scrollLeft(-dx);
}

/** Typed one character at a time, as the library does, each asked about: any of
 *  them can close a window or press the button that has the keyboard. */
export async function typeOnDesktop(text: string, signal?: AbortSignal, by: PressedBy = "model"): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const { keyboard } = await nut();
  if (by === "owner") { await keyboard.type(text); return; }
  for (const [n, character] of [...text].entries()) {
    await pressOnceAllowed(keyboard, () => refuseKeysToOwnWindow(), () => keyboard.type(character), signal)
      .catch((e) => { throw n > 0 && e instanceof OwnWindowError ? e.after(`The first ${n} characters were typed.`) : e; });
  }
}

// Press `keyNames` together as ONE chord (modifiers held while the final key is
// struck, e.g. ["cmd","shift","t"]) — not sequential taps. For repeated taps
// (Tab Tab Tab) the caller invokes press multiple times.
//
// `holdMs` keeps the chord down that long before releasing it: a game reads
// the keys that are down on each frame, and a 6 ms tap is shorter than a frame
// at 60 fps, so a character walked only when a tap happened to land on one
// (Handler mode playing a platformer on the Mac, 2026-12-19/20). A stop
// during the hold ends it at once, and the finally below still releases.
export async function pressKeys(keyNames: string[], signal?: AbortSignal, holdMs = 0, by: PressedBy = "model"): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const mod = await nut();
  const keys = keyNames.map((k) => resolveKey(mod, k));
  // resolveKey resolves enum members dynamically (string → numeric Key), so
  // re-type the variadic methods to accept the numeric values.
  const kb = mod.keyboard as unknown as {
    pressKey: (...k: number[]) => Promise<unknown>;
    releaseKey: (...k: number[]) => Promise<unknown>;
  };
  // One key per call, both ways. A multi-key call is read by the provider as
  // "last key, the rest as its modifiers" and the native side refuses a
  // modifier that is not alt/ctrl/shift/meta: a chord released in any other
  // shape threw before releasing anything, and Alt+Tab left Alt and Tab held
  // at the OS level, so no app could be typed in and Esc closed windows
  // (2026-12-04). Single keys carry no modifiers, so every release lands.
  if (by !== "owner") await refuseKeysToOwnWindow(keyNames);
  const pressed: number[] = [];
  try {
    for (const [i, key] of keys.entries()) {
      // Each key as it goes down: one before it can have closed the window in front.
      if (by === "owner") await kb.pressKey(key);
      else await pressOnceAllowed(mod.keyboard, () => refuseKeysToOwnWindow(keyNames.slice(0, i + 1)), () => kb.pressKey(key), signal);
      pressed.push(key);
    }
    if (holdMs > 0) await sleep(holdMs, signal);
    checkAbort(signal);
  } finally {
    // ALWAYS release, last pressed first so modifiers lift last: a thrown
    // abort (or anything) between press and release must not leave a key
    // latched. Mirrors the finally-release dragMouse uses for the mouse button.
    await releaseAll(kb, pressed.reverse());
  }
}

/** One key going down or up, `at` ms after a timeline starts (tools/key-sequence.ts). */
export interface KeyEdge { at: number; key: string; down: boolean }

/**
 * Play key edges in time order, each at its moment from the start, so one
 * call carries a second or more of play (hold right, tap jump twice) instead
 * of one model step per tap. Every key name is resolved before anything goes
 * down. Two steps may hold the same key over each other: it goes down with
 * the first and up with the last. A stop ends the timeline at once, and
 * whatever is still down is released, as pressKeys does. Each key is held off
 * Agent X's own windows as it goes down: the plan can switch windows itself.
 */
export async function playKeyEdges(edges: readonly KeyEdge[], signal?: AbortSignal): Promise<void> {
  assertSupportedOS();
  await assertPermission();
  checkAbort(signal);
  const mod = await nut();
  const codes = edges.map((e) => resolveKey(mod, e.key));
  const kb = mod.keyboard as unknown as {
    pressKey: (...k: number[]) => Promise<unknown>;
    releaseKey: (...k: number[]) => Promise<unknown>;
  };
  const held = new Map<number, number>(); // key code → steps holding it
  const heldNames = new Map<number, string>();
  await refuseKeysToOwnWindow(edges.slice(0, 1).map((e) => e.key)); // before the clock starts: the first ask is the slow one
  const start = performance.now();
  try {
    for (let i = 0; i < edges.length; i++) {
      const wait = edges[i].at - (performance.now() - start);
      if (wait > 0) await sleep(wait, signal);
      checkAbort(signal);
      const code = codes[i];
      const n = held.get(code) ?? 0;
      if (edges[i].down) {
        if (n === 0) {
          await pressOnceAllowed(mod.keyboard, () => refuseKeysToOwnWindow([...heldNames.values(), edges[i].key]), () => kb.pressKey(code), signal);
        }
        heldNames.set(code, edges[i].key);
        held.set(code, n + 1);
      } else if (n === 1) {
        held.delete(code);
        heldNames.delete(code);
        await kb.releaseKey(code);
      } else if (n > 1) held.set(code, n - 1);
    }
  } finally {
    await releaseAll(kb, [...held.keys()].reverse());
  }
}

// Release each key, attempting every one even when one throws (a key left down
// is worse than a lost error), then surface the first failure.
async function releaseAll(kb: { releaseKey: (...k: number[]) => Promise<unknown> }, keys: number[]): Promise<void> {
  let first: unknown;
  for (const key of keys) {
    try { await kb.releaseKey(key); } catch (e) { first ??= e; }
  }
  if (first !== undefined) throw first;
}

// User-facing key name → nut.js Key enum member name. Single letters (a-z) and
// digits (0-9) are resolved dynamically below, so only named/aliased keys live
// here. Aliases (cmd/win/option/esc/…) map the words a model naturally emits.
const KEY_ALIASES: Record<string, string> = {
  ctrl: "LeftControl", control: "LeftControl",
  alt: "LeftAlt", option: "LeftAlt", opt: "LeftAlt",
  shift: "LeftShift",
  enter: "Return", return: "Return",
  tab: "Tab", esc: "Escape", escape: "Escape", space: "Space", spacebar: "Space",
  backspace: "Backspace", delete: "Delete", del: "Delete",
  up: "Up", down: "Down", left: "Left", right: "Right",
  home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown",
  capslock: "CapsLock", insert: "Insert", print: "Print", scrolllock: "ScrollLock", pause: "Pause",
  minus: "Minus", equal: "Equal", comma: "Comma", period: "Period", slash: "Slash",
  semicolon: "Semicolon", quote: "Quote", backtick: "Grave", grave: "Grave",
  leftbracket: "LeftBracket", rightbracket: "RightBracket", backslash: "Backslash",
  // Media keys: they reach what is playing, in whichever app holds it.
  playpause: "AudioPlay", mute: "AudioMute", volumeup: "AudioVolUp", volumedown: "AudioVolDown",
  nexttrack: "AudioNext", prevtrack: "AudioPrev",
};

const OS_KEY_NAMES = new Set(["win", "windows", "super", "meta"]);
const COMMAND_KEY_NAMES = new Set(["cmd", "command"]);

/**
 * The operating-system key a name means on this platform. nut.js has a
 * separate key for each (LeftCmd is the Mac's Command, LeftWin the Windows
 * key), and the Windows input library rejects LeftCmd: every name used to
 * map to LeftCmd, so on Windows "win" failed with "Invalid key code" and a
 * model that wanted the Start menu or Run dialog had no way to press it
 * (2026-12-17). "cmd" on Windows is refused with what to use instead rather
 * than guessed at: a Mac shortcut wants ctrl, a model naming the key wants win.
 * Undefined for a name that is not an OS key.
 */
export function osKeyMember(lower: string, platform: NodeJS.Platform): string | undefined {
  if (platform === "darwin") return OS_KEY_NAMES.has(lower) || COMMAND_KEY_NAMES.has(lower) ? "LeftCmd" : undefined;
  if (COMMAND_KEY_NAMES.has(lower)) {
    throw new Error(
      `"${lower}" is the macOS Command key, which this Windows machine does not have. ` +
      `For a shortcut use "ctrl" (ctrl+s saves, ctrl+c copies); for the Windows key use "win" (win+r opens Run).`,
    );
  }
  return OS_KEY_NAMES.has(lower) ? "LeftWin" : undefined;
}

function resolveKey(mod: typeof import("@nut-tree-fork/nut-js"), name: string) {
  const { Key } = mod as unknown as { Key: Record<string, number> };
  const raw = name.trim();
  const lower = raw.toLowerCase();

  const osKey = osKeyMember(lower, process.platform);
  if (osKey && Key[osKey] !== undefined) return Key[osKey];

  const aliased = KEY_ALIASES[lower];
  if (aliased && Key[aliased] !== undefined) return Key[aliased];

  // Function keys F1–F24.
  const fn = lower.match(/^f([1-9]|1\d|2[0-4])$/);
  if (fn) {
    const member = `F${fn[1]}`;
    if (Key[member] !== undefined) return Key[member];
  }

  // Single letter a–z.
  if (/^[a-z]$/.test(lower)) {
    const member = lower.toUpperCase();
    if (Key[member] !== undefined) return Key[member];
  }

  // Single digit 0–9 (top-row digits are Num0–Num9 in nut.js).
  if (/^[0-9]$/.test(lower)) {
    const member = `Num${lower}`;
    if (Key[member] !== undefined) return Key[member];
  }

  throw new Error(
    `Unknown key "${raw}". Use a letter (a-z), digit (0-9), a function key (f1-f12), ` +
    `a modifier (ctrl, alt, shift, win on Windows / cmd on macOS), or a named key (enter, tab, esc, space, backspace, ` +
    `delete, up, down, left, right, home, end, pageup, pagedown).`,
  );
}
