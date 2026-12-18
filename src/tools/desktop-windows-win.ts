/**
 * The desktop's open windows, as Alt+Tab lists them, and bringing one to the
 * front, asked of Windows itself.
 *
 * Without them a drive turn switched apps by pixels: "go back to Word" was
 * Alt+Tab and a look, which landed on the wrong window, and "go to my
 * YouTube" opened a second Chrome window beside the one already open (live,
 * 2026-12-18). The input library's own window list is every top-level window
 * (373 here, mostly hidden helpers such as "GDI+ Window"); the filter below is
 * the one Alt+Tab applies: visible, unowned, not a tool window, not cloaked
 * (a window on another virtual desktop, or a suspended UWP frame).
 *
 * Windows only; null elsewhere, or when the native calls are unavailable.
 */
import { createRequire } from "node:module";

type Koffi = typeof import("koffi");

/** One window Alt+Tab would show, front to back. `id` is its handle's
 *  address, the same for the window's whole life. */
export interface DesktopWindow { id: string; title: string; minimized: boolean; handle: unknown }

interface Win32 {
  koffi: Koffi;
  EnumWindows: (cb: unknown, lparam: number) => boolean;
  IsWindowVisible: (hwnd: unknown) => boolean;
  IsIconic: (hwnd: unknown) => boolean;
  GetWindow: (hwnd: unknown, cmd: number) => unknown;
  GetWindowLongPtrW: (hwnd: unknown, index: number) => number | bigint;
  GetWindowTextW: (hwnd: unknown, buf: Buffer, max: number) => number;
  DwmGetWindowAttribute: (hwnd: unknown, attr: number, out: number[], size: number) => number;
  GetForegroundWindow: () => unknown;
  SetForegroundWindow: (hwnd: unknown) => boolean;
  ShowWindow: (hwnd: unknown, cmd: number) => boolean;
  keybd_event: (vk: number, scan: number, flags: number, extra: number) => void;
}

const GW_OWNER = 4;
const GWL_EXSTYLE = -20;
const WS_EX_TOOLWINDOW = 0x80;
const DWMWA_CLOAKED = 14;
const SW_RESTORE = 9;
const VK_MENU = 0x12;
const KEYEVENTF_KEYUP = 2;
const TITLE_MAX = 256;

let api: Win32 | null | undefined;

function win32(): Win32 | null {
  if (api !== undefined) return api;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as Koffi;
    koffi.proto("bool __stdcall LAX_WIN_ENUM_PROC(void *hwnd, intptr lparam)");
    const user32 = koffi.load("user32.dll");
    const dwm = koffi.load("dwmapi.dll");
    api = {
      koffi,
      EnumWindows: user32.func("bool __stdcall EnumWindows(LAX_WIN_ENUM_PROC *cb, intptr lparam)"),
      IsWindowVisible: user32.func("bool __stdcall IsWindowVisible(void *hwnd)"),
      IsIconic: user32.func("bool __stdcall IsIconic(void *hwnd)"),
      GetWindow: user32.func("void * __stdcall GetWindow(void *hwnd, uint32 cmd)"),
      GetWindowLongPtrW: user32.func("intptr __stdcall GetWindowLongPtrW(void *hwnd, int index)"),
      GetWindowTextW: user32.func("int __stdcall GetWindowTextW(void *hwnd, _Out_ uint8_t *buf, int max)"),
      DwmGetWindowAttribute: dwm.func("long __stdcall DwmGetWindowAttribute(void *hwnd, uint32 attr, _Out_ uint32 *out, uint32 size)"),
      GetForegroundWindow: user32.func("void * __stdcall GetForegroundWindow()"),
      SetForegroundWindow: user32.func("bool __stdcall SetForegroundWindow(void *hwnd)"),
      ShowWindow: user32.func("bool __stdcall ShowWindow(void *hwnd, int cmd)"),
      keybd_event: user32.func("void __stdcall keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)"),
    };
  } catch {
    api = null; // koffi or user32 unavailable: the caller says windows can't be listed here
  }
  return api;
}

function altTabTitle(w: Win32, hwnd: unknown): string | null {
  if (!w.IsWindowVisible(hwnd) || w.GetWindow(hwnd, GW_OWNER)) return null;
  if (Number(w.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) & WS_EX_TOOLWINDOW) return null;
  const cloaked = [0];
  w.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloaked, 4);
  if (cloaked[0]) return null;
  const buf = Buffer.alloc(TITLE_MAX * 2);
  const n = w.GetWindowTextW(hwnd, buf, TITLE_MAX);
  const title = buf.toString("utf16le", 0, n * 2).trim();
  return title || null;
}

/** The windows Alt+Tab would show, front to back; null where Windows can't say. */
export function listDesktopWindows(platform: NodeJS.Platform = process.platform): DesktopWindow[] | null {
  if (platform !== "win32") return null;
  const w = win32();
  if (!w) return null;
  const out: DesktopWindow[] = [];
  // The callback runs only during the call, so a plain function serves.
  const each = (hwnd: unknown): boolean => {
    try {
      const title = altTabTitle(w, hwnd);
      if (title) out.push({ id: String(w.koffi.address(hwnd)), title, minimized: w.IsIconic(hwnd), handle: hwnd });
    } catch { /* one window that won't answer is left out; the rest still list */ }
    return true;
  };
  try {
    w.EnumWindows(each, 0);
  } catch {
    return null; // the enumeration itself failed: Windows can't say
  }
  return out;
}

function isFront(w: Win32, hwnd: unknown): boolean {
  const front = w.GetForegroundWindow();
  return !!front && w.koffi.address(front) === w.koffi.address(hwnd);
}

/**
 * Bring a window to the front, restoring it if minimized. Windows lets a
 * background process take the foreground only right after input, so when the
 * plain call is refused, an Alt tap (the documented unlock) comes first and it
 * is asked again. True once the window is in front.
 */
export async function focusDesktopWindow(win: DesktopWindow): Promise<boolean> {
  const w = win32();
  if (!w) return false;
  if (w.IsIconic(win.handle)) w.ShowWindow(win.handle, SW_RESTORE);
  w.SetForegroundWindow(win.handle);
  if (await becomesFront(w, win.handle)) return true;
  w.keybd_event(VK_MENU, 0, 0, 0);
  w.SetForegroundWindow(win.handle);
  w.keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0);
  return becomesFront(w, win.handle);
}

/** The foreground moves a moment after the call; wait for it, briefly. */
async function becomesFront(w: Win32, hwnd: unknown): Promise<boolean> {
  for (let i = 0; i < 6; i++) {
    if (isFront(w, hwnd)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
