/**
 * The desktop's open windows, and bringing one forward, on whichever OS this
 * is: Windows asks user32 in the server (desktop-windows-win.ts), the Mac
 * asks its Accessibility API in the reader's own process (ui-automation.ts,
 * mac-accessibility.ts). Null where windows can't be listed: another OS, or
 * a Mac where Agent X has no Accessibility grant.
 */
import { focusDesktopWindow, listDesktopWindows, type DesktopWindow } from "./desktop-windows-win.js";
import { raiseMacWindow, readMacWindows } from "./ui-automation.js";

export type { DesktopWindow } from "./desktop-windows-win.js";

/** The open windows, front first. */
export async function openWindows(platform: NodeJS.Platform = process.platform): Promise<DesktopWindow[] | null> {
  if (platform === "win32") return listDesktopWindows(platform);
  if (platform !== "darwin") return null;
  try {
    const windows = await readMacWindows(platform);
    return windows && windows.map((w) => ({ ...w, handle: undefined }));
  } catch {
    return null; // the reader stopped or timed out: windows can't be listed this time
  }
}

/** Bring a window forward, restoring it if minimized; true once it is in front. */
export async function bringWindowForward(win: DesktopWindow, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform === "win32") return focusDesktopWindow(win);
  try {
    return await raiseMacWindow(win.id, platform);
  } catch {
    return false; // the reader stopped or timed out: the caller says the window would not come forward
  }
}
