/**
 * The Mac's open windows, their controls, tabs and the selected text, read
 * through the macOS Accessibility API: the Mac's half of what UI Automation
 * gives on Windows (ui-automation-win.ts, desktop-windows-win.ts).
 *
 * Accessibility, not CoreGraphics' window list, names the windows: a window's
 * title from CoreGraphics needs Screen Recording, which the server does not
 * hold (the desktop app captures the screen for it), while Accessibility is
 * the grant the computer tool already needs to click and type. CoreGraphics
 * is asked only which apps have windows, front to back.
 *
 * Runs only in its helper process (mac-accessibility-helper.ts), never in the
 * server: a native call that goes wrong there ends the helper, and the tool
 * says it could not read, instead of taking the server down.
 *
 * Positions are global display points, top-left of the main display: the
 * space the input driver clicks in on a Mac.
 */
import { createRequire } from "node:module";
import type { UiControl, UiTab, UiWindowRead } from "./ui-automation-win.js";

type Koffi = typeof import("koffi");
export type Ptr = bigint | null;
type Fn = (...args: unknown[]) => unknown;

/** One window as the Mac lists it: `id` names it to the other calls here. */
export interface MacWindow { id: string; title: string; minimized: boolean }

const UTF8 = 0x08000100;
const AX_OK = 0;
const AX_POINT = 1;
const AX_SIZE = 2;
const CF_NUMBER_SINT64 = 4;
const CG_ON_SCREEN = 1;
const CG_ALL = 0;
const CG_EXCLUDE_DESKTOP = 16;
/** At most this many apps are asked for their windows. */
const APPS_MAX = 40;
/** At most this many elements are looked at in one window, and this deep. */
const ELEMENT_SCAN_MAX = 3000;
const DEPTH_MAX = 40;
const VALUE_MAX = 200;
/** Window kinds the app switcher shows; palettes and popovers are left out. */
const LISTED_SUBROLES = new Set(["AXStandardWindow", "AXDialog", "AXSystemDialog", ""]);

/** Accessibility roles, as the type names the Windows reader gives. */
const ROLE_TYPES: Readonly<Record<string, string>> = {
  AXButton: "button", AXMenuButton: "button", AXPopUpButton: "combobox", AXComboBox: "combobox",
  AXCheckBox: "checkbox", AXRadioButton: "radio", AXTextField: "edit", AXTextArea: "edit", AXSearchField: "edit",
  AXLink: "link", AXMenuItem: "menuitem", AXMenuBarItem: "menu", AXSlider: "slider", AXIncrementor: "spinner",
  AXTab: "tab", AXStaticText: "text", AXCell: "dataitem", AXRow: "listitem", AXDisclosureTriangle: "button",
};
const VALUE_TYPES = new Set(["edit", "combobox"]);

export interface Mac {
  koffi: Koffi;
  f: Record<string, Fn>;
  strings: Map<string, Ptr>;
  types: { string: unknown; array: unknown; boolean: unknown; number: unknown; axValue: unknown };
  yes: Ptr;
  no: Ptr;
}

let api: Mac | null | undefined;

const FUNCTIONS: Record<"cf" | "ax" | "cg", string[]> = {
  cf: [
    "void *CFStringCreateWithCString(void *alloc, const char *s, uint32 enc)",
    "long CFStringGetLength(void *s)",
    "long CFStringGetMaximumSizeForEncoding(long len, uint32 enc)",
    "bool CFStringGetCString(void *s, _Out_ uint8_t *buf, long size, uint32 enc)",
    "ulong CFGetTypeID(void *cf)",
    "ulong CFStringGetTypeID()", "ulong CFArrayGetTypeID()", "ulong CFBooleanGetTypeID()", "ulong CFNumberGetTypeID()",
    "long CFArrayGetCount(void *a)",
    "void *CFArrayGetValueAtIndex(void *a, long i)",
    "void *CFDictionaryGetValue(void *d, void *key)",
    "bool CFBooleanGetValue(void *b)",
    "bool CFNumberGetValue(void *n, long type, _Out_ int64_t *out)",
    "void CFRelease(void *cf)",
  ],
  ax: [
    "bool AXIsProcessTrusted()",
    "void *AXUIElementCreateApplication(int pid)",
    "void *AXUIElementCreateSystemWide()",
    "int AXUIElementCopyAttributeValue(void *el, void *attr, _Out_ void **out)",
    "int AXUIElementSetAttributeValue(void *el, void *attr, void *value)",
    "int AXUIElementPerformAction(void *el, void *action)",
    "int AXUIElementGetPid(void *el, _Out_ int *pid)",
    "ulong AXValueGetTypeID()",
    "bool AXValueGetValue(void *v, int type, _Out_ LAX_AX_PAIR *out)",
  ],
  cg: ["void *CGWindowListCopyWindowInfo(uint32 option, uint32 relativeTo)"],
};

/** The frameworks these reads call, loaded once; null off a Mac. */
export function macFrameworks(): Mac | null {
  if (api !== undefined) return api;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as Koffi;
    koffi.struct("LAX_AX_PAIR", { a: "double", b: "double" });
    const libs = {
      cf: koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"),
      ax: koffi.load("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices"),
      cg: koffi.load("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics"),
    };
    const f: Record<string, Fn> = {};
    for (const [lib, defs] of Object.entries(FUNCTIONS) as Array<[keyof typeof libs, string[]]>) {
      for (const def of defs) f[/(\w+)\(/.exec(def)![1]] = libs[lib].func(def) as unknown as Fn;
    }
    const constant = (name: string): Ptr => koffi.decode(libs.cf.symbol(name), "void *") as Ptr;
    api = {
      koffi, f, strings: new Map(),
      types: {
        string: f.CFStringGetTypeID(), array: f.CFArrayGetTypeID(), boolean: f.CFBooleanGetTypeID(),
        number: f.CFNumberGetTypeID(), axValue: f.AXValueGetTypeID(),
      },
      yes: constant("kCFBooleanTrue"),
      no: constant("kCFBooleanFalse"),
    };
  } catch {
    api = null; // not a Mac, or the frameworks would not load: every read here answers null
  }
  return api;
}

/** A CFString for a fixed name, made once and kept. */
export function cfString(m: Mac, s: string): Ptr {
  let p = m.strings.get(s);
  if (p === undefined) { p = m.f.CFStringCreateWithCString(null, s, UTF8) as Ptr; m.strings.set(s, p); }
  return p;
}

function typeOf(m: Mac, p: Ptr): unknown { return p ? m.f.CFGetTypeID(p) : undefined; }

export function stringOf(m: Mac, p: Ptr): string {
  if (!p || typeOf(m, p) !== m.types.string) return "";
  const size = Number(m.f.CFStringGetMaximumSizeForEncoding(m.f.CFStringGetLength(p), UTF8)) + 1;
  const buf = Buffer.alloc(size);
  if (!m.f.CFStringGetCString(p, buf, size, UTF8)) return "";
  const end = buf.indexOf(0);
  return buf.toString("utf8", 0, end < 0 ? size : end).replace(/\s+/g, " ").trim();
}

export function numberOf(m: Mac, p: Ptr): number | undefined {
  if (!p) return undefined;
  const t = typeOf(m, p);
  if (t === m.types.boolean) return m.f.CFBooleanGetValue(p) ? 1 : 0;
  if (t !== m.types.number) return undefined;
  const out = [0];
  return m.f.CFNumberGetValue(p, CF_NUMBER_SINT64, out) ? Number(out[0]) : undefined;
}

/** An attribute's value, handed to `use` and released after; undefined when it has none. */
export function withAttr<T>(m: Mac, el: Ptr, name: string, use: (v: Ptr) => T): T | undefined {
  const out: Ptr[] = [null];
  if (m.f.AXUIElementCopyAttributeValue(el, cfString(m, name), out) !== AX_OK || !out[0]) return undefined;
  try { return use(out[0]); } finally { m.f.CFRelease(out[0]); }
}

const attrString = (m: Mac, el: Ptr, name: string): string => withAttr(m, el, name, (v) => stringOf(m, v)) ?? "";
const attrNumber = (m: Mac, el: Ptr, name: string): number | undefined => withAttr(m, el, name, (v) => numberOf(m, v));

function attrPair(m: Mac, el: Ptr, name: string, kind: number): { a: number; b: number } | undefined {
  return withAttr(m, el, name, (v) => {
    if (typeOf(m, v) !== m.types.axValue) return undefined;
    const out: Record<string, number> = {};
    return m.f.AXValueGetValue(v, kind, out) ? { a: out.a, b: out.b } : undefined;
  });
}

/** Each element of an array attribute, alive only while `each` runs. */
function eachOf(m: Mac, el: Ptr, name: string, each: (item: Ptr, i: number) => boolean | void): void {
  withAttr(m, el, name, (arr) => {
    if (typeOf(m, arr) !== m.types.array) return;
    const n = Number(m.f.CFArrayGetCount(arr));
    for (let i = 0; i < n; i++) if (each(m.f.CFArrayGetValueAtIndex(arr, i) as Ptr, i) === false) return;
  });
}

/** The pids of apps with ordinary windows: on screen front to back, then the rest. */
function appPids(m: Mac): number[] {
  const pids: number[] = [];
  for (const option of [CG_ON_SCREEN | CG_EXCLUDE_DESKTOP, CG_ALL | CG_EXCLUDE_DESKTOP]) {
    const list = m.f.CGWindowListCopyWindowInfo(option, 0) as Ptr;
    if (!list) continue;
    try {
      const n = Number(m.f.CFArrayGetCount(list));
      for (let i = 0; i < n && pids.length < APPS_MAX; i++) {
        const d = m.f.CFArrayGetValueAtIndex(list, i) as Ptr;
        if (numberOf(m, m.f.CFDictionaryGetValue(d, cfString(m, "kCGWindowLayer")) as Ptr) !== 0) continue;
        const pid = numberOf(m, m.f.CFDictionaryGetValue(d, cfString(m, "kCGWindowOwnerPID")) as Ptr);
        if (pid && !pids.includes(pid)) pids.push(pid);
      }
    } finally { m.f.CFRelease(list); }
  }
  return pids;
}

/** The orb's own window, which is no window to work in (desktop/src/drive-orb.ts). */
const isOrb = (pid: number, title: string): boolean => title === "Handler mode" && String(pid) === process.env.LAX_DESKTOP_PID;

/** Each listed window of one app, with its element, alive only while `each` runs. */
function eachWindow(m: Mac, pid: number, each: (win: MacWindow, el: Ptr) => boolean | void): boolean {
  const app = m.f.AXUIElementCreateApplication(pid) as Ptr;
  if (!app) return true;
  try {
    const appName = attrString(m, app, "AXTitle");
    const seen = new Map<string, number>();
    let go = true;
    eachOf(m, app, "AXWindows", (el) => {
      if (!LISTED_SUBROLES.has(attrString(m, el, "AXSubrole"))) return;
      const own = attrString(m, el, "AXTitle");
      if (isOrb(pid, own)) return;
      const k = seen.get(own) ?? 0;
      seen.set(own, k + 1);
      const title = own && appName && own !== appName ? `${own} - ${appName}` : own || appName;
      if (!title) return;
      go = each({ id: `${pid}:${k}:${own}`, title, minimized: attrNumber(m, el, "AXMinimized") === 1 }, el) !== false;
      return go;
    });
    return go;
  } finally { m.f.CFRelease(app); }
}

/** The open windows, front app first; null where Accessibility is not granted. */
export function listMacWindows(): MacWindow[] | null {
  const m = macFrameworks();
  if (!m || !m.f.AXIsProcessTrusted()) return null;
  const out: MacWindow[] = [];
  for (const pid of appPids(m)) eachWindow(m, pid, (w) => { out.push(w); });
  return out;
}

/** Run `use` on the window `id` names, or on the focused window when omitted. */
function onWindow<T>(m: Mac, id: string | undefined, use: (el: Ptr, title: string) => T): T | undefined {
  if (id) {
    const pid = Number(id.split(":")[0]);
    let result: T | undefined;
    eachWindow(m, pid, (w, el) => { if (w.id !== id) return; result = use(el, w.title); return false; });
    return result;
  }
  const sys = m.f.AXUIElementCreateSystemWide() as Ptr;
  try {
    return withAttr(m, sys, "AXFocusedApplication", (app) => withAttr(m, app, "AXFocusedWindow", (win) => {
      const own = attrString(m, win, "AXTitle"), appName = attrString(m, app, "AXTitle");
      return use(win, own && appName && own !== appName ? `${own} - ${appName}` : own || appName);
    }));
  } finally { m.f.CFRelease(sys); }
}

function frontPid(m: Mac): number | undefined {
  const sys = m.f.AXUIElementCreateSystemWide() as Ptr;
  try {
    return withAttr(m, sys, "AXFocusedApplication", (app) => {
      const pid = [0];
      return m.f.AXUIElementGetPid(app, pid) === AX_OK ? pid[0] : undefined;
    });
  } finally { m.f.CFRelease(sys); }
}

/** Bring a window forward, restoring it if minimized. True once its app is in front. */
export async function focusMacWindow(id: string): Promise<boolean> {
  const m = macFrameworks();
  if (!m) return false;
  const pid = Number(id.split(":")[0]);
  const found = onWindow(m, id, (el) => {
    if (attrNumber(m, el, "AXMinimized") === 1) m.f.AXUIElementSetAttributeValue(el, cfString(m, "AXMinimized"), m.no);
    m.f.AXUIElementPerformAction(el, cfString(m, "AXRaise"));
    return true;
  });
  if (!found) return false;
  const app = m.f.AXUIElementCreateApplication(pid) as Ptr;
  try { m.f.AXUIElementSetAttributeValue(app, cfString(m, "AXFrontmost"), m.yes); } finally { m.f.CFRelease(app); }
  for (let i = 0; i < 10; i++) {
    if (frontPid(m) === pid) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/** One element as a control, or null for one that is not one or not on screen. */
function controlOf(m: Mac, el: Ptr): UiControl | null {
  const type = ROLE_TYPES[attrString(m, el, "AXRole")];
  if (!type) return null;
  const pos = attrPair(m, el, "AXPosition", AX_POINT), size = attrPair(m, el, "AXSize", AX_SIZE);
  if (!pos || !size || size.a <= 0 || size.b <= 0) return null;
  const secure = attrString(m, el, "AXSubrole") === "AXSecureTextField";
  const text = type === "text" || (VALUE_TYPES.has(type) && !secure) ? attrString(m, el, "AXValue").slice(0, VALUE_MAX) : "";
  const name = attrString(m, el, "AXTitle") || attrString(m, el, "AXDescription") || (type === "text" ? text : "");
  if (!name && type === "text") return null;
  return {
    type, name,
    ...(VALUE_TYPES.has(type) && text ? { value: text } : {}),
    x: Math.round(pos.a), y: Math.round(pos.b), width: Math.round(size.a), height: Math.round(size.b),
    focused: attrNumber(m, el, "AXFocused") === 1,
    enabled: attrNumber(m, el, "AXEnabled") !== 0,
  };
}

/** Walk the element tree under a window, `visit` on each element. */
function walk(m: Mac, root: Ptr, visit: (el: Ptr) => void): void {
  let scanned = 0;
  const go = (el: Ptr, depth: number): void => {
    if (scanned++ >= ELEMENT_SCAN_MAX || depth > DEPTH_MAX) return;
    visit(el);
    eachOf(m, el, "AXChildren", (child) => { go(child, depth + 1); return scanned < ELEMENT_SCAN_MAX; });
  };
  go(root, 0);
}

/** The window's controls (front window when `id` is omitted); null where they can't be read. */
export function readMacControls(id?: string, max = 400): UiWindowRead | null {
  const m = macFrameworks();
  if (!m || !m.f.AXIsProcessTrusted()) return null;
  return onWindow(m, id, (win, title) => {
    const controls: UiControl[] = [];
    let truncated = false;
    walk(m, win, (el) => {
      const c = controlOf(m, el);
      if (!c) return;
      if (controls.length < max) controls.push(c); else truncated = true;
    });
    return { title, controls, truncated };
  }) ?? null;
}

/** A browser window's tabs: Safari's and Chrome's are radio buttons of subrole AXTabButton. */
function eachTab(m: Mac, win: Ptr, visit: (el: Ptr, i: number) => void): void {
  let i = 0;
  walk(m, win, (el) => {
    const role = attrString(m, el, "AXRole");
    if (role === "AXTab" || (role === "AXRadioButton" && attrString(m, el, "AXSubrole") === "AXTabButton")) visit(el, i++);
  });
}

export function readMacTabs(id: string): UiTab[] | null {
  const m = macFrameworks();
  if (!m || !m.f.AXIsProcessTrusted()) return null;
  return onWindow(m, id, (win) => {
    const tabs: UiTab[] = [];
    eachTab(m, win, (el) => { tabs.push({ name: attrString(m, el, "AXTitle") || attrString(m, el, "AXDescription"), selected: attrNumber(m, el, "AXValue") === 1 }); });
    return tabs;
  }) ?? null;
}

/** Bring a window's tab number `index` (from readMacTabs) forward, as a click on it would. */
export function selectMacTab(id: string, index: number): boolean {
  const m = macFrameworks();
  if (!m) return false;
  return onWindow(m, id, (win) => {
    let pressed = false;
    eachTab(m, win, (el, i) => { if (i === index) pressed = m.f.AXUIElementPerformAction(el, cfString(m, "AXPress")) === AX_OK; });
    return pressed;
  }) ?? false;
}

/** The text selected in the focused element: "" when none, null where it can't be read. */
export function readMacSelection(maxChars: number): string | null {
  const m = macFrameworks();
  if (!m || !m.f.AXIsProcessTrusted()) return null;
  const sys = m.f.AXUIElementCreateSystemWide() as Ptr;
  try {
    return withAttr(m, sys, "AXFocusedUIElement", (el) => attrString(m, el, "AXSelectedText").slice(0, maxChars)) ?? "";
  } finally { m.f.CFRelease(sys); }
}
