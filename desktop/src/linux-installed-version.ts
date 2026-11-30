/**
 * Linux: the installer's version file names the AppImage on disk.
 *
 * The installer records the version of the AppImage it places, and on a later
 * run refuses a feed older than that (scripts/installer/linux-desktop.mjs). The
 * app's own updater then replaces the same file with newer versions and
 * relaunches it, which the installer never sees. So the app, when it starts as
 * the AppImage the installer placed, writes its own version there: after an
 * in-app update the floor is the version that is actually installed.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";

import { linuxInstallLayout, readLinuxInstalledVersion, writeLinuxInstalledVersion } from "./contract/linux-install";

export interface LinuxInstalledVersionFacts {
  platform: NodeJS.Platform;
  packaged: boolean;
  /** The running AppImage (the APPIMAGE variable its runtime sets), if any. */
  appImage: string | undefined;
  version: string;
  home?: string;
  realpath?: (path: string) => string;
  log?: Pick<Console, "warn">;
}

/** Records this app's version for the installer when it runs as the AppImage
 *  the installer placed. True when the file now names this version. */
export function recordLinuxInstalledVersion(facts: LinuxInstalledVersionFacts): boolean {
  if (facts.platform !== "linux" || !facts.packaged || !facts.appImage) return false;
  const layout = linuxInstallLayout(facts.home ?? homedir());
  const realpath = facts.realpath ?? realpathSync;
  let installed: string;
  try { installed = realpath(layout.appImage); } catch { return false; } // no installer-placed AppImage
  try {
    if (realpath(facts.appImage) !== installed) return false;
    if (readLinuxInstalledVersion(layout.installedVersion) === facts.version) return true;
    writeLinuxInstalledVersion(layout.installedVersion, facts.version);
    return true;
  } catch (error) {
    // The file cannot be written: the installer then keeps its own record,
    // a lower bound, as before.
    (facts.log ?? console).warn("[linux-install] could not record the installed version:", error instanceof Error ? error.message : String(error));
    return false;
  }
}
