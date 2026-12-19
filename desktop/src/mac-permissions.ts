// The macOS grants Agent X's desktop tools and Handler mode need, and how to
// read, ask for and open each. Accessibility (mouse and keyboard), Screen
// Recording (screenshots) and the Microphone (listening) are granted by macOS,
// never by Agent X: the grant lives in System Settings, so all Agent X can do
// is read it, put itself in the list, and open the right pane. The guided
// sheet that walks through them is mac-permission-sheet.ts.
import { app, desktopCapturer, shell, systemPreferences } from "electron";
import { dirname } from "path";

export type MacPermission = "accessibility" | "screen" | "microphone";
export const MAC_PERMISSIONS: readonly MacPermission[] = ["accessibility", "screen", "microphone"];

export type PermissionStatus = "granted" | "denied" | "restricted" | "not-determined" | "unknown" | "unsupported";

const MAC_PANE: Record<MacPermission, string> = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
};

export function isMacPermission(value: unknown): value is MacPermission {
  return typeof value === "string" && (MAC_PERMISSIONS as readonly string[]).includes(value);
}

/** The grant as macOS reports it now, without asking. "unsupported" off macOS:
 *  Windows and Linux ask for none of these per app (the Windows microphone
 *  prompt comes from the page's own request). */
export function permissionStatus(kind: MacPermission, platform: NodeJS.Platform = process.platform): PermissionStatus {
  if (platform !== "darwin") return "unsupported";
  if (kind === "accessibility") return systemPreferences.isTrustedAccessibilityClient(false) ? "granted" : "denied";
  try {
    return systemPreferences.getMediaAccessStatus(kind === "screen" ? "screen" : "microphone") as PermissionStatus;
  } catch {
    return "unknown";
  }
}

/** The grants not given yet, on macOS; none anywhere else. */
export function missingPermissions(
  platform: NodeJS.Platform = process.platform,
  statusOf: (kind: MacPermission) => PermissionStatus = (kind) => permissionStatus(kind, platform),
): MacPermission[] {
  if (platform !== "darwin") return [];
  return MAC_PERMISSIONS.filter((kind) => statusOf(kind) !== "granted");
}

/** Open the System Settings pane for `kind`, or Windows' microphone page;
 *  false where the OS has no such page. */
export function openPermissionPane(kind: MacPermission, platform: NodeJS.Platform = process.platform): boolean {
  const url = platform === "darwin" ? MAC_PANE[kind]
    : platform === "win32" && kind === "microphone" ? "ms-settings:privacy-microphone" : undefined;
  if (url) void shell.openExternal(url);
  return !!url;
}

/** The .app bundle the running executable is inside, the thing dragged into
 *  a System Settings list; null when it is not in one (a dev run). */
export function appBundlePath(exe: string = app.getPath("exe")): string | null {
  for (let dir = dirname(exe); dir !== dirname(dir); dir = dirname(dir)) {
    if (dir.endsWith(".app")) return dir;
  }
  return null;
}

/** Does the user drag the app into the pane's list for `kind`? The microphone
 *  has a macOS prompt of its own; the other two only a list to switch on. */
export function grantedByDragging(kind: MacPermission): boolean {
  return kind !== "microphone";
}

/**
 * Ask macOS for `kind` the one way each allows: the microphone's own prompt;
 * for Accessibility, the trust prompt, which also adds Agent X to the list
 * (switched off); for Screen Recording, a capture attempt, which is what puts
 * an app in that list. Resolves once macOS has answered or listed it.
 */
export async function askForPermission(kind: MacPermission): Promise<void> {
  if (kind === "microphone") {
    await systemPreferences.askForMediaAccess("microphone").catch(() => false);
  } else if (kind === "accessibility") {
    systemPreferences.isTrustedAccessibilityClient(true);
  } else {
    await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }).catch(() => []);
  }
}
