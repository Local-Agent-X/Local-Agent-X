/**
 * Which monitor holds the window in front, asked of Windows itself.
 *
 * The input library's window rectangle is clipped to the primary monitor: a
 * Chrome window maximized on the second monitor came back as left 1912,
 * width 8, so its centre sat on monitor 0, every look photographed the wrong
 * screen, and the model, seeing no Chrome, clicked around to "bring it
 * forward" (live, 2026-12-18). MonitorFromWindow answers from the window's
 * real placement, and the device name it gives (\\.\DISPLAY2) is the one
 * listMonitors reports, whatever the display scaling, so no rectangle from one
 * coordinate space is compared with one from another.
 *
 * Windows only; null elsewhere, or when the native call is unavailable, and
 * the caller falls back to the window's rectangle.
 */
import { createRequire } from "node:module";

type Koffi = typeof import("koffi");

interface Win32 {
  GetForegroundWindow: () => unknown;
  MonitorFromWindow: (hwnd: unknown, flags: number) => unknown;
  GetMonitorInfoW: (monitor: unknown, info: { cbSize: number; szDevice?: string }) => boolean;
}

/** MONITOR_DEFAULTTONEAREST: a window off every screen still gets the nearest one. */
const NEAREST = 2;
/** sizeof(MONITORINFOEXW): cbSize, two RECTs, dwFlags, WCHAR[32]. */
const MONITORINFOEXW_SIZE = 4 + 16 + 16 + 4 + 64;

let api: Win32 | null | undefined;

function win32(): Win32 | null {
  if (api !== undefined) return api;
  try {
    const koffi = createRequire(import.meta.url)("koffi") as Koffi;
    const rect = koffi.struct("LAX_FG_RECT", { left: "long", top: "long", right: "long", bottom: "long" });
    koffi.struct("LAX_FG_MONITORINFOEXW", {
      cbSize: "uint32", rcMonitor: rect, rcWork: rect, dwFlags: "uint32", szDevice: koffi.array("char16_t", 32, "String"),
    });
    const user32 = koffi.load("user32.dll");
    api = {
      GetForegroundWindow: user32.func("void * __stdcall GetForegroundWindow()"),
      MonitorFromWindow: user32.func("void * __stdcall MonitorFromWindow(void *hwnd, uint32 flags)"),
      GetMonitorInfoW: user32.func("bool __stdcall GetMonitorInfoW(void *monitor, _Inout_ LAX_FG_MONITORINFOEXW *info)"),
    };
  } catch {
    api = null; // koffi or user32 unavailable: the look falls back to the rectangle
  }
  return api;
}

/** The device name (\\.\DISPLAY1, …) of the monitor holding the focused
 *  window, or null where Windows cannot say. */
export function foregroundMonitorName(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "win32") return null;
  const w = win32();
  if (!w) return null;
  try {
    const hwnd = w.GetForegroundWindow();
    if (!hwnd) return null;
    const monitor = w.MonitorFromWindow(hwnd, NEAREST);
    if (!monitor) return null;
    const info: { cbSize: number; szDevice?: string } = { cbSize: MONITORINFOEXW_SIZE };
    if (!w.GetMonitorInfoW(monitor, info)) return null;
    return info.szDevice?.replace(/\0.*$/s, "") || null;
  } catch {
    return null; // the native call failed: the look falls back to the rectangle
  }
}
