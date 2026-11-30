// GENERATED from src/desktop-contract/linux-install.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// The Linux desktop install: where the installer puts the app, the AppArmor
// profile that lets its sandbox start, and how the server and the desktop app
// describe it to the user. Three programs read it:
// the server, the desktop app (desktop/src/contract/, a copy) and the Linux
// installer (scripts/installer/linux-install.mjs, generated from this file by
// scripts/check-installer-copies.mjs, because the installer runs before
// anything is built).

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  /** The AppArmor profile the installer writes for the user to install. */
  apparmorProfile: string;
}

/** Where the installer puts the desktop app under a home directory. */
export function linuxInstallLayout(home: string): LinuxInstallLayout {
  const appDirectory = join(home, ".local", "share", "local-agent-x");
  return {
    appDirectory,
    appImage: join(appDirectory, "Local-Agent-X.AppImage"),
    installedVersion: join(appDirectory, "version"),
    apparmorProfile: join(appDirectory, "local-agent-x.apparmor"),
  };
}

// Ubuntu 23.10+ lets a program create user namespaces, which Chromium's
// sandbox needs, only when an AppArmor profile allows it. The installer
// writes one for the AppImage (scripts/installer/linux-sandbox-gate.mjs); the
// user installs it with sudo. The installer's launcher and the app's own
// dialog (desktop/src/linux-sandbox-check.ts) give the same commands and count
// it as allowing the sandbox on the same facts.

/** The name the profile loads under. */
export const APPARMOR_PROFILE_NAME = "local-agent-x";
/** Where the profile must be installed. */
export const APPARMOR_PROFILE_TARGET = "/etc/apparmor.d/local-agent-x";
/** The kernel's list of loaded profiles; root-only on most systems. */
export const APPARMOR_LOADED_PROFILES = "/sys/kernel/security/apparmor/profiles";

const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

/** The commands that install the profile the installer wrote at `source`. */
export function apparmorProfileCommands(source: string): string {
  return `sudo install -m 644 ${shellQuote(source)} ${APPARMOR_PROFILE_TARGET}\n`
    + `sudo apparmor_parser -r ${APPARMOR_PROFILE_TARGET}`;
}

/**
 * Whether the profile is installed and loaded. The kernel's list of loaded
 * profiles is root-only on most systems; when it cannot be read, an installed
 * file is taken as loaded (apparmor.service loads it at boot).
 */
export function apparmorProfileLoaded({
  exists = existsSync,
  readProfiles = () => readFileSync(APPARMOR_LOADED_PROFILES, "utf-8"),
}: { exists?: (path: string) => boolean; readProfiles?: () => string } = {}): boolean {
  if (!exists(APPARMOR_PROFILE_TARGET)) return false;
  let profiles: string;
  try { profiles = readProfiles(); } catch { return true; }
  return profiles.split("\n").some((line) => line.startsWith(`${APPARMOR_PROFILE_NAME} `));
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
