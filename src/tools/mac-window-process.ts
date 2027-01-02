/**
 * Which process a press would reach on the Mac: the owner of the window a
 * mouse-down at a point would hit, and of what has the keyboard. The Mac's half
 * of window-process-win.ts.
 *
 * NSWindow's windowNumberAtPoint answers for every app's windows and with the
 * hit test a real click gets, so a window clicks pass through (the control
 * glow, desktop/src/control-glow.ts) is passed through here too; CoreGraphics'
 * window list then says whose it is. The keyboard is asked of Accessibility by
 * the element that has it, not by the front app: Spotlight takes the keys
 * while another app stays in front.
 *
 * Runs only in the Mac's helper process (mac-accessibility-helper.ts).
 */
import { createRequire } from "node:module";
import { cfString, macFrameworks, numberOf, withAttr, type Ptr } from "./mac-accessibility.js";
import type { WindowProcess } from "./window-process-win.js";

const CG_INCLUDING_WINDOW = 8;
const PATH_MAX = 4096;

interface MacPress {
  /** The number of the window a mouse-down at this point (top-left origin) hits, 0 for none. */
  windowAt: (x: number, y: number) => number;
  pathOf: (pid: number) => string;
}

let api: MacPress | null | undefined;

function macPress(): MacPress | null {
  if (api !== undefined) return api;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
    koffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
    const objc = koffi.load("/usr/lib/libobjc.A.dylib");
    const cg = koffi.load("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics");
    const proc = koffi.load("/usr/lib/libproc.dylib");
    koffi.struct("LAX_NS_POINT", { x: "double", y: "double" });
    const getClass = objc.func("void *objc_getClass(const char *name)");
    const selector = objc.func("void *sel_registerName(const char *name)");
    const send = objc.func("long objc_msgSend(void *self, void *op, LAX_NS_POINT point, long below)");
    const mainDisplay = cg.func("uint32 CGMainDisplayID()");
    const pixelsHigh = cg.func("size_t CGDisplayPixelsHigh(uint32 display)");
    const pidPath = proc.func("int proc_pidpath(int pid, _Out_ uint8_t *buf, uint32 size)");
    const window = getClass("NSWindow"), op = selector("windowNumberAtPoint:belowWindowWithWindowNumber:");
    api = {
      // AppKit counts up from the main display's bottom edge, the pointer down from its top.
      windowAt: (x, y) => Number(send(window, op, { x, y: Number(pixelsHigh(mainDisplay())) - y }, 0)),
      pathOf: (pid) => { const buf = Buffer.alloc(PATH_MAX); return buf.toString("utf8", 0, Math.max(0, Number(pidPath(pid, buf, PATH_MAX)))); },
    };
  } catch {
    api = null; // not a Mac, or the frameworks would not load: the caller treats the owner as unknown
  }
  return api;
}

const processOf = (press: MacPress, pid: number | undefined): WindowProcess | null => (pid ? { pid, program: press.pathOf(pid) } : null);

/** The process whose window a click at this point would land on. */
export function macProcessAtPoint(x: number, y: number): WindowProcess | null {
  const m = macFrameworks(), press = macPress();
  const number = m && press ? press.windowAt(x, y) : 0;
  if (!m || !press || number <= 0) return null;
  const list = m.f.CGWindowListCopyWindowInfo(CG_INCLUDING_WINDOW, number) as Ptr;
  if (!list) return null;
  try {
    if (Number(m.f.CFArrayGetCount(list)) < 1) return null;
    const info = m.f.CFArrayGetValueAtIndex(list, 0) as Ptr;
    return processOf(press, numberOf(m, m.f.CFDictionaryGetValue(info, cfString(m, "kCGWindowOwnerPID")) as Ptr));
  } finally { m.f.CFRelease(list); }
}

/** The process that has the keyboard. */
export function macFocusedProcess(): WindowProcess | null {
  const m = macFrameworks(), press = macPress();
  if (!m || !press) return null;
  const pidOf = (el: Ptr): number | undefined => { const pid = [0]; return m.f.AXUIElementGetPid(el, pid) === 0 ? pid[0] : undefined; };
  const sys = m.f.AXUIElementCreateSystemWide() as Ptr;
  try {
    return processOf(press, withAttr(m, sys, "AXFocusedUIElement", pidOf) ?? withAttr(m, sys, "AXFocusedApplication", pidOf));
  } finally { m.f.CFRelease(sys); }
}
