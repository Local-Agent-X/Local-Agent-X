/**
 * A window's controls and the selected text, asked of Windows' UI Automation.
 *
 * Runs inside the UI Automation worker thread (ui-automation-worker.ts),
 * never on the server's own thread: a read of a large window can take a
 * while, and the server must not wait on it. The COM interfaces are called
 * through koffi by their vtable slots, numbered from UIAutomationClient.h
 * (Windows SDK 10.0.26100); no PowerShell, whose generated scripts Defender's
 * script scanner has blocked before (screen capture, 2026-05-30).
 *
 * Measured 2026-12-18: Calculator's 56 elements in 48 ms, a Chrome window's
 * 159 in 68 ms. The rectangles are desktop pixels: the thread is made
 * per-monitor DPI aware first, so a scaled display reads in the pixels the
 * input driver clicks in.
 */
import { createRequire } from "node:module";

type Koffi = typeof import("koffi");

/** One control on screen. x/y/width/height are desktop pixels. */
export interface UiControl {
  type: string;
  name: string;
  value?: string;
  x: number; y: number; width: number; height: number;
  focused: boolean;
  enabled: boolean;
}

/** A window's controls in document order; `truncated` when more were there. */
export interface UiWindowRead { title: string; controls: UiControl[]; truncated: boolean }

/** A window's tab (a browser's, say), in strip order; `selected` is the one showing. */
export interface UiTab { name: string; selected: boolean }

const CLSID_CUIAutomation = "ff48dba4-60ef-4201-aa87-54103eef594e";
const IID_IUIAutomation = "30cbe57d-d9d0-452a-ab13-7ac5ac4825ee";
const IID_IUIAutomationTextPattern = "32eba289-3583-42c9-9c59-3b6d9a1e9b6a";
const IID_IUIAutomationSelectionItemPattern = "a8efa66a-0fda-421a-9194-38021f3578ea";

// Vtable slots (IUnknown is 0-2).
const UIA = { ElementFromHandleBuildCache: 10, GetFocusedElement: 8, ControlViewCondition: 18, CreateCacheRequest: 20 };
const ELEMENT = {
  FindAllBuildCache: 8, GetCachedPropertyValue: 12, GetCurrentPatternAs: 14, CurrentIsPassword: 35,
  CachedControlType: 53, CachedName: 55, CachedHasKeyboardFocus: 58, CachedIsEnabled: 60,
  CachedIsOffscreen: 70, CachedBoundingRectangle: 75,
};
const ARRAY = { Length: 3, GetElement: 4 };
const CACHE_ADD_PROPERTY = 3;
const TEXT_GET_SELECTION = 5;
const RANGE_GET_TEXT = 12;

const PROP = { BoundingRectangle: 30001, ControlType: 30003, Name: 30005, HasKeyboardFocus: 30008, IsEnabled: 30010, IsPassword: 30019, IsOffscreen: 30022, Value: 30045 };
const TEXT_PATTERN = 10014;
const SELECTION_ITEM_PATTERN = 10010;
const SELECTION_ITEM_SELECT = 3;
const TAB_ITEM = 50019;
const PROP_IS_SELECTED = 30079;
const TREE_SCOPE_DESCENDANTS = 4;
const VT_BSTR = 8;
const VT_BOOL = 11;
const DPI_PER_MONITOR_AWARE_V2 = -4;

/** The control types worth naming, by UI Automation's id. */
export const CONTROL_TYPES: Readonly<Record<number, string>> = {
  50000: "button", 50002: "checkbox", 50003: "combobox", 50004: "edit", 50005: "link", 50007: "listitem",
  50009: "menu", 50011: "menuitem", 50013: "radio", 50015: "slider", 50016: "spinner", 50019: "tab",
  50020: "text", 50024: "treeitem", 50029: "dataitem", 50031: "splitbutton", 50035: "header",
};
/** Types whose value (what is typed in them) is read too. */
const VALUE_TYPES = new Set(["edit", "combobox"]);
/** At most this many elements are looked at in one window. */
const ELEMENT_SCAN_MAX = 3000;
const VALUE_MAX = 200;

interface Com {
  koffi: Koffi;
  uia: unknown;
  SysFreeString: (p: unknown) => void;
  SysStringLen: (p: unknown) => number;
  VariantClear: (v: unknown) => number;
  GetForegroundWindow: () => unknown;
  GetWindowTextW: (hwnd: unknown, buf: Buffer, max: number) => number;
  EnumWindows: (cb: unknown, l: number) => boolean;
  protos: Map<string, unknown>;
}

let com: Com | null | undefined;

function guid(s: string): { a: number; b: number; c: number; d: number[] } {
  const h = s.replace(/-/g, "");
  return {
    a: parseInt(h.slice(0, 8), 16), b: parseInt(h.slice(8, 12), 16), c: parseInt(h.slice(12, 16), 16),
    d: Array.from({ length: 8 }, (_, i) => parseInt(h.slice(16 + i * 2, 18 + i * 2), 16)),
  };
}

/** UI Automation, set up once per thread; null where it is unavailable. */
function uiAutomation(): Com | null {
  if (com !== undefined) return com;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as Koffi;
    koffi.struct("LAX_UIA_GUID", { a: "uint32", b: "uint16", c: "uint16", d: koffi.array("uint8", 8) });
    koffi.struct("LAX_UIA_RECT", { left: "int32", top: "int32", right: "int32", bottom: "int32" });
    koffi.struct("LAX_UIA_VARIANT", { vt: "uint16", r1: "uint16", r2: "uint16", r3: "uint16", p: "void *", p2: "void *" });
    koffi.proto("bool __stdcall LAX_UIA_ENUM(void *hwnd, intptr l)");
    const ole = koffi.load("ole32.dll");
    const oleaut = koffi.load("oleaut32.dll");
    const user32 = koffi.load("user32.dll");
    user32.func("intptr __stdcall SetThreadDpiAwarenessContext(intptr ctx)")(DPI_PER_MONITOR_AWARE_V2);
    ole.func("long __stdcall CoInitializeEx(void *r, uint32 c)")(null, 0); // multithreaded: no message pump needed
    const create = ole.func("long __stdcall CoCreateInstance(LAX_UIA_GUID *clsid, void *outer, uint32 ctx, LAX_UIA_GUID *iid, _Out_ void **out)");
    const out: unknown[] = [null];
    const hr = create(guid(CLSID_CUIAutomation), null, 1 | 4, guid(IID_IUIAutomation), out) as number;
    if (hr < 0 || !out[0]) throw new Error(`CoCreateInstance 0x${(hr >>> 0).toString(16)}`);
    com = {
      koffi, uia: out[0], protos: new Map(),
      SysFreeString: oleaut.func("void __stdcall SysFreeString(void *s)"),
      SysStringLen: oleaut.func("uint32 __stdcall SysStringLen(void *s)"),
      VariantClear: oleaut.func("long __stdcall VariantClear(_Inout_ LAX_UIA_VARIANT *v)"),
      GetForegroundWindow: user32.func("void * __stdcall GetForegroundWindow()"),
      GetWindowTextW: user32.func("int __stdcall GetWindowTextW(void *hwnd, _Out_ uint8_t *buf, int max)"),
      EnumWindows: user32.func("bool __stdcall EnumWindows(LAX_UIA_ENUM *cb, intptr l)"),
    };
  } catch {
    com = null; // not Windows, or UI Automation would not start: the caller says controls can't be read here
  }
  return com;
}

/** Call slot `index` of a COM object's vtable; throws on a failed HRESULT. */
function call(c: Com, obj: unknown, index: number, sig: string, ...args: unknown[]): void {
  let proto = c.protos.get(sig);
  if (!proto) {
    proto = c.koffi.proto(`long __stdcall LAX_UIA_P${c.protos.size}(void *self${sig ? `, ${sig}` : ""})`);
    c.protos.set(sig, proto);
  }
  const vtbl = c.koffi.decode(obj, "void *");
  const fn = c.koffi.decode(vtbl, index * 8, "void *");
  const hr = c.koffi.call(fn, proto as never, obj, ...args) as number;
  if (hr < 0) throw new Error(`UI Automation call ${index} failed: 0x${(hr >>> 0).toString(16)}`);
}

function release(c: Com, obj: unknown): void {
  if (!obj) return;
  let proto = c.protos.get("release");
  if (!proto) { proto = c.koffi.proto("uint32 __stdcall LAX_UIA_RELEASE(void *self)"); c.protos.set("release", proto); }
  const vtbl = c.koffi.decode(obj, "void *");
  c.koffi.call(c.koffi.decode(vtbl, 16, "void *"), proto as never, obj);
}

function bstrText(c: Com, p: unknown): string {
  if (!p) return "";
  const n = c.SysStringLen(p);
  return n ? String.fromCharCode(...(c.koffi.decode(p, c.koffi.array("uint16", n)) as number[])) : "";
}

/** Read a BSTR out-parameter and free it. */
function takeBstr(c: Com, p: unknown): string {
  const s = bstrText(c, p);
  if (p) c.SysFreeString(p);
  return s;
}

function windowTitle(c: Com, hwnd: unknown): string {
  const buf = Buffer.alloc(512);
  const n = c.GetWindowTextW(hwnd, buf, 256);
  return buf.toString("utf16le", 0, n * 2).trim();
}

/** The window whose handle address is `id` (desktop-windows-win.ts), or the front one. */
function targetWindow(c: Com, id?: string): unknown {
  if (!id) return c.GetForegroundWindow();
  let found: unknown = null;
  c.EnumWindows((hwnd: unknown) => {
    if (String(c.koffi.address(hwnd)) !== id) return true;
    found = hwnd;
    return false;
  }, 0);
  return found;
}

function cacheRequest(c: Com): unknown {
  const out: unknown[] = [null];
  call(c, c.uia, UIA.CreateCacheRequest, "_Out_ void **out", out);
  for (const id of Object.values(PROP)) call(c, out[0], CACHE_ADD_PROPERTY, "int id", id);
  return out[0];
}

function cachedValue(c: Com, el: unknown): string | undefined {
  const isPassword: Record<string, unknown> = {};
  call(c, el, ELEMENT.GetCachedPropertyValue, "int id, _Out_ LAX_UIA_VARIANT *v", PROP.IsPassword, isPassword);
  // VT_BOOL, true is -1 in the low bytes; unknown reads as a password: its value is never read.
  if (isPassword.vt !== VT_BOOL || isPassword.p) return undefined;
  const v: Record<string, unknown> = {};
  call(c, el, ELEMENT.GetCachedPropertyValue, "int id, _Out_ LAX_UIA_VARIANT *v", PROP.Value, v);
  const text = v.vt === VT_BSTR ? bstrText(c, v.p) : "";
  c.VariantClear(v);
  return text ? text.slice(0, VALUE_MAX) : undefined;
}

/** One element of a cached read, or null for one not worth naming. */
function controlOf(c: Com, el: unknown): UiControl | null {
  const ct = [0];
  call(c, el, ELEMENT.CachedControlType, "_Out_ int *ct", ct);
  const type = CONTROL_TYPES[ct[0]];
  if (!type) return null;
  const off = [0];
  call(c, el, ELEMENT.CachedIsOffscreen, "_Out_ int *b", off);
  if (off[0]) return null;
  const r: Record<string, number> = {};
  call(c, el, ELEMENT.CachedBoundingRectangle, "_Out_ LAX_UIA_RECT *r", r);
  const width = r.right - r.left, height = r.bottom - r.top;
  if (!(width > 0 && height > 0)) return null;
  const nm: unknown[] = [null];
  call(c, el, ELEMENT.CachedName, "_Out_ void **out", nm);
  const name = takeBstr(c, nm[0]).replace(/\s+/g, " ").trim();
  const value = VALUE_TYPES.has(type) ? cachedValue(c, el) : undefined;
  if (!name && !value && type !== "edit") return null;
  const focus = [0], enabled = [0];
  call(c, el, ELEMENT.CachedHasKeyboardFocus, "_Out_ int *b", focus);
  call(c, el, ELEMENT.CachedIsEnabled, "_Out_ int *b", enabled);
  return {
    type, name, ...(value ? { value } : {}),
    x: r.left, y: r.top, width, height,
    focused: !!focus[0], enabled: !!enabled[0],
  };
}

/** The visible controls of a window (the front one when no id is given), or
 *  null where UI Automation is unavailable or the window is gone. */
export function readWindowControls(windowId?: string, max = 400): UiWindowRead | null {
  const c = uiAutomation();
  if (!c) return null;
  const hwnd = targetWindow(c, windowId);
  if (!hwnd) return null;
  const cache = cacheRequest(c);
  const cond: unknown[] = [null], root: unknown[] = [null], arr: unknown[] = [null];
  try {
    call(c, c.uia, UIA.ControlViewCondition, "_Out_ void **out", cond);
    call(c, c.uia, UIA.ElementFromHandleBuildCache, "void *hwnd, void *cache, _Out_ void **out", hwnd, cache, root);
    call(c, root[0], ELEMENT.FindAllBuildCache, "int scope, void *cond, void *cache, _Out_ void **out", TREE_SCOPE_DESCENDANTS, cond[0], cache, arr);
    const len = [0];
    call(c, arr[0], ARRAY.Length, "_Out_ int *n", len);
    const controls: UiControl[] = [];
    let truncated = false;
    for (let i = 0; i < Math.min(len[0], ELEMENT_SCAN_MAX); i++) {
      const el: unknown[] = [null];
      call(c, arr[0], ARRAY.GetElement, "int i, _Out_ void **out", i, el);
      try {
        const control = controlOf(c, el[0]);
        if (control) {
          if (controls.length >= max) { truncated = true; break; }
          controls.push(control);
        }
      } catch { /* one element that won't answer is left out; the rest still read */ } finally { release(c, el[0]); }
    }
    return { title: windowTitle(c, hwnd), controls, truncated: truncated || len[0] > ELEMENT_SCAN_MAX };
  } finally {
    for (const o of [arr[0], root[0], cond[0], cache]) release(c, o);
  }
}

/** The text selected in the focused control, at most `maxChars`; "" when
 *  nothing is selected, null where it can't be read. Never a password field's. */
export function readSelectedText(maxChars: number): string | null {
  const c = uiAutomation();
  if (!c) return null;
  const focused: unknown[] = [null], pattern: unknown[] = [null], ranges: unknown[] = [null], range: unknown[] = [null];
  try {
    call(c, c.uia, UIA.GetFocusedElement, "_Out_ void **out", focused);
    const pw = [0];
    call(c, focused[0], ELEMENT.CurrentIsPassword, "_Out_ int *b", pw);
    if (pw[0]) return "";
    call(c, focused[0], ELEMENT.GetCurrentPatternAs, "int id, LAX_UIA_GUID *iid, _Out_ void **out", TEXT_PATTERN, guid(IID_IUIAutomationTextPattern), pattern);
    if (!pattern[0]) return "";
    call(c, pattern[0], TEXT_GET_SELECTION, "_Out_ void **out", ranges);
    const len = [0];
    call(c, ranges[0], ARRAY.Length, "_Out_ int *n", len);
    if (!len[0]) return "";
    call(c, ranges[0], ARRAY.GetElement, "int i, _Out_ void **out", 0, range);
    const text: unknown[] = [null];
    call(c, range[0], RANGE_GET_TEXT, "int max, _Out_ void **out", maxChars, text);
    return takeBstr(c, text[0]);
  } catch {
    return null; // the focused control has no text to read: the caller says nothing about a selection
  } finally {
    for (const o of [range[0], ranges[0], pattern[0], focused[0]]) release(c, o);
  }
}

/** Every tab element under the window, in order, with the caller's look at each. */
function eachTab<T>(c: Com, windowId: string, visit: (el: unknown, name: string, selected: boolean, i: number) => T | undefined): T | undefined {
  const hwnd = targetWindow(c, windowId);
  if (!hwnd) return undefined;
  const cache: unknown[] = [null], cond: unknown[] = [null], root: unknown[] = [null], arr: unknown[] = [null];
  try {
    call(c, c.uia, UIA.CreateCacheRequest, "_Out_ void **out", cache);
    for (const id of [PROP.Name, PROP.ControlType, PROP_IS_SELECTED]) call(c, cache[0], CACHE_ADD_PROPERTY, "int id", id);
    call(c, c.uia, UIA.ControlViewCondition, "_Out_ void **out", cond);
    call(c, c.uia, UIA.ElementFromHandleBuildCache, "void *hwnd, void *cache, _Out_ void **out", hwnd, cache[0], root);
    call(c, root[0], ELEMENT.FindAllBuildCache, "int scope, void *cond, void *cache, _Out_ void **out", TREE_SCOPE_DESCENDANTS, cond[0], cache[0], arr);
    const len = [0];
    call(c, arr[0], ARRAY.Length, "_Out_ int *n", len);
    let tab = 0;
    for (let i = 0; i < Math.min(len[0], ELEMENT_SCAN_MAX); i++) {
      const el: unknown[] = [null];
      call(c, arr[0], ARRAY.GetElement, "int i, _Out_ void **out", i, el);
      try {
        const ct = [0];
        call(c, el[0], ELEMENT.CachedControlType, "_Out_ int *ct", ct);
        if (ct[0] !== TAB_ITEM) continue;
        const nm: unknown[] = [null];
        call(c, el[0], ELEMENT.CachedName, "_Out_ void **out", nm);
        const sel: Record<string, unknown> = {};
        call(c, el[0], ELEMENT.GetCachedPropertyValue, "int id, _Out_ LAX_UIA_VARIANT *v", PROP_IS_SELECTED, sel);
        const out = visit(el[0], takeBstr(c, nm[0]).replace(/\s+/g, " ").trim(), sel.vt === VT_BOOL && !!sel.p, tab++);
        if (out !== undefined) return out;
      } finally { release(c, el[0]); }
    }
    return undefined;
  } finally {
    for (const o of [arr[0], root[0], cond[0], cache[0]]) release(c, o);
  }
}

/** The window's tabs, minimized or not; [] for a window with none, null where they can't be read. */
export function readWindowTabs(windowId: string): UiTab[] | null {
  const c = uiAutomation();
  if (!c) return null;
  const tabs: UiTab[] = [];
  eachTab(c, windowId, (_el, name, selected) => { tabs.push({ name, selected }); return undefined; });
  return tabs;
}

/** Bring the window's tab number `index` (from readWindowTabs) forward, the
 *  way the tab strip itself would: UI Automation's Select, no mouse. */
export function selectWindowTab(windowId: string, index: number): boolean {
  const c = uiAutomation();
  if (!c) return false;
  return eachTab(c, windowId, (el, _name, _selected, i) => {
    if (i !== index) return undefined;
    const pattern: unknown[] = [null];
    try {
      call(c, el, ELEMENT.GetCurrentPatternAs, "int id, LAX_UIA_GUID *iid, _Out_ void **out", SELECTION_ITEM_PATTERN, guid(IID_IUIAutomationSelectionItemPattern), pattern);
      if (!pattern[0]) return false;
      call(c, pattern[0], SELECTION_ITEM_SELECT, "");
      return true;
    } finally { release(c, pattern[0]); }
  }) ?? false;
}
