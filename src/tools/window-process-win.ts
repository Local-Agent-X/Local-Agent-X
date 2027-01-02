/**
 * Which process a press would reach, asked of Windows itself: the owner of the
 * window at a point, and of the one that has the keyboard.
 *
 * WindowFromPoint does the hit test a real click gets, so a window clicks pass
 * through (the control glow, desktop/src/control-glow.ts) is passed through
 * here too. Points are in the space the input library moves the pointer in:
 * both are this process's calls.
 *
 * Windows only; null elsewhere, or when the native calls are unavailable.
 */
import { createRequire } from "node:module";

type Koffi = typeof import("koffi");

/** The process that owns a window, and its program's path ("" when unreadable).
 *  `browser`, whether it is a web browser, comes with the Mac's answer only
 *  (null: can't be told); Windows is asked by the program (registered-browsers-win.ts). */
export interface WindowProcess { pid: number; program: string; browser?: boolean | null }

interface Win32 {
  WindowFromPoint: (point: { x: number; y: number }) => unknown;
  GetAncestor: (hwnd: unknown, which: number) => unknown;
  GetForegroundWindow: () => unknown;
  GetWindowThreadProcessId: (hwnd: unknown, pid: number[]) => number;
  OpenProcess: (access: number, inherit: boolean, pid: number) => unknown;
  QueryFullProcessImageNameW: (process: unknown, flags: number, buf: Buffer, size: number[]) => boolean;
  CloseHandle: (handle: unknown) => boolean;
}

const GA_ROOT = 2;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PATH_MAX = 1024;

let api: Win32 | null | undefined;

function win32(): Win32 | null {
  if (api !== undefined) return api;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as Koffi;
    koffi.struct("LAX_PRESS_POINT", { x: "long", y: "long" });
    const user32 = koffi.load("user32.dll");
    const kernel32 = koffi.load("kernel32.dll");
    api = {
      WindowFromPoint: user32.func("void * __stdcall WindowFromPoint(LAX_PRESS_POINT point)"),
      GetAncestor: user32.func("void * __stdcall GetAncestor(void *hwnd, uint32 which)"),
      GetForegroundWindow: user32.func("void * __stdcall GetForegroundWindow()"),
      GetWindowThreadProcessId: user32.func("uint32 __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32 *pid)"),
      OpenProcess: kernel32.func("void * __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)"),
      QueryFullProcessImageNameW: kernel32.func("bool __stdcall QueryFullProcessImageNameW(void *process, uint32 flags, _Out_ uint8_t *buf, _Inout_ uint32 *size)"),
      CloseHandle: kernel32.func("bool __stdcall CloseHandle(void *handle)"),
    };
  } catch {
    api = null; // not Windows, or koffi unavailable: the caller treats the owner as unknown
  }
  return api;
}

function programOf(w: Win32, pid: number): string {
  const handle = w.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
  if (!handle) return "";
  try {
    const buf = Buffer.alloc(PATH_MAX * 2), size = [PATH_MAX];
    return w.QueryFullProcessImageNameW(handle, 0, buf, size) ? buf.toString("utf16le", 0, size[0] * 2) : "";
  } finally { w.CloseHandle(handle); }
}

function ownerOf(w: Win32, hwnd: unknown): WindowProcess | null {
  if (!hwnd) return null;
  const pid = [0];
  w.GetWindowThreadProcessId(w.GetAncestor(hwnd, GA_ROOT) ?? hwnd, pid);
  return pid[0] ? { pid: pid[0], program: programOf(w, pid[0]) } : null;
}

/** The process whose window a click at this point would land on. */
export function processAtPoint(x: number, y: number): WindowProcess | null {
  const w = win32();
  return w && ownerOf(w, w.WindowFromPoint({ x: Math.round(x), y: Math.round(y) }));
}

/** The process whose window has the keyboard. */
export function focusedProcess(): WindowProcess | null {
  const w = win32();
  return w && ownerOf(w, w.GetForegroundWindow());
}
