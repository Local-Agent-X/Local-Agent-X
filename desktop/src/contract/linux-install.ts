// GENERATED from src/desktop-contract/linux-install.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// The Linux desktop install: where the installer puts the app, and how the
// server and the desktop app describe it to the user. Three programs read it:
// the server, the desktop app (desktop/src/contract/, a copy) and the Linux
// installer (scripts/installer/linux-install.mjs, generated from this file by
// scripts/check-installer-copies.mjs, because the installer runs before
// anything is built).

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** What updates a Linux install the AppImage's own updater cannot: the
 *  installer, run again from the repository the install came from. */
export const LINUX_REINSTALL_COMMAND = "./install.sh";

/** Where docs/linux.md walks through that install, the page a Linux desktop
 *  app too old for the current code is sent to. */
export const LINUX_INSTALL_DOCS_URL = "https://github.com/Local-Agent-X/Local-Agent-X/blob/main/docs/linux.md#install";

export interface LinuxInstallLayout {
  appDirectory: string;
  /** The AppImage. electron-updater replaces this file in place. */
  appImage: string;
  /** The version of that AppImage, one line. */
  installedVersion: string;
}

/** Where the installer puts the desktop app under a home directory. */
export function linuxInstallLayout(home: string): LinuxInstallLayout {
  const appDirectory = join(home, ".local", "share", "local-agent-x");
  return {
    appDirectory,
    appImage: join(appDirectory, "Local-Agent-X.AppImage"),
    installedVersion: join(appDirectory, "version"),
  };
}

const INSTALLED_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The version file's version, or null when it is missing or not a version. */
export function readLinuxInstalledVersion(path: string): string | null {
  try {
    const version = readFileSync(path, "utf-8").trim();
    return INSTALLED_VERSION.test(version) ? version : null;
  } catch {
    return null;
  }
}

/**
 * Write the version file. The installer writes it when it places an AppImage;
 * the app writes it when it starts as that AppImage, so after the app has
 * updated itself the file names the version on disk, and the installer's
 * refusal to go backwards starts from there. Written next to the target and
 * renamed over it: a reader never sees half a line.
 */
export function writeLinuxInstalledVersion(path: string, version: string): void {
  if (!INSTALLED_VERSION.test(version)) throw new Error(`Not a version: ${JSON.stringify(version)}`);
  const staged = `${path}.partial`;
  rmSync(staged, { force: true });
  try {
    writeFileSync(staged, `${version}\n`, { mode: 0o644 });
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}
