/**
 * The names of the apps on this machine, as the owner would say them: what
 * the Start menu and the desktop's shortcuts call them on Windows, the
 * Applications folders on the Mac, the launcher entries on Linux. Handler
 * mode's listener is told to expect them (src/drive-mode/vocabulary.ts), so
 * "switch to Claude Code" is not heard as "Clawed Code".
 *
 * Read from the folders, plus, on Windows, the Store apps (Claude, ChatGPT,
 * Calculator), which have no shortcut file: Get-StartApps in a PowerShell run
 * in the background (~0.7 s), never one the caller waits on twice
 * (installedApps keeps the list), and never synchronously.
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";

/** Entries that are not apps a person opens by name. */
const NOT_AN_APP = /uninstall|readme|read me|\bhelp\b|documentation|manual|module docs|website|release notes|license|changelog|what's new|reset preferences|command prompt for|cross tools|native tools/i;

/** Start menu folders of tools nobody opens by voice (dfrgui, iSCSI Initiator, the SDK's kits). */
const SKIPPED_FOLDERS = new Set(["administrative tools", "windows kits"]);

/** The Store apps' names: their app ids hold a "!" (family!app); a desktop app's is a path. */
const STORE_APPS_SCRIPT = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-StartApps | Where-Object { $_.AppID -like '*!*' } | ForEach-Object { $_.Name }";
const STORE_APPS_TIMEOUT_MS = 5_000;

/** How long a list is reused: apps are installed rarely, and a session opens often. */
export const INSTALLED_APPS_TTL_MS = 10 * 60_000;

/** "Python 3.12 (64-bit)" → "Python 3.12": the bitness or edition in brackets is not said. */
export function spokenAppName(raw: string): string | null {
  const name = raw.replace(/\s*\((?:x86|x64|64-bit|32-bit|new)\)\s*$/i, "").replace(/\s+/g, " ").trim();
  if (!name || name.length > 60 || NOT_AN_APP.test(name) || /^https?:/i.test(name)) return null;
  if (/^[a-z0-9]+$/.test(name)) return null; // "dfrgui", "services": a program's file name, not what it is called
  return name;
}

/** Files under `dir` (to `depth` folders down) whose extension is `ext`. A folder that cannot be read has none. */
async function filesIn(dir: string, ext: string, depth: number): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory() && extname(e.name).toLowerCase() === ext) found.push(path); // a Mac .app is a folder
    else if (e.isDirectory() && depth > 0 && !SKIPPED_FOLDERS.has(e.name.toLowerCase())) found.push(...await filesIn(path, ext, depth - 1));
    else if (e.isFile() && extname(e.name).toLowerCase() === ext) found.push(path);
  }
  return found;
}

const stem = (path: string): string => basename(path, extname(path));

/** The Store apps' names, or none when PowerShell fails or is slow. */
function windowsStoreApps(): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", STORE_APPS_SCRIPT],
        { encoding: "utf-8", timeout: STORE_APPS_TIMEOUT_MS, windowsHide: true },
        (err, out) => resolve(err ? [] : out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)));
    } catch {
      resolve([]);
    }
  });
}

async function windowsApps(env: NodeJS.ProcessEnv, storeApps: () => Promise<string[]>): Promise<string[]> {
  const home = env.USERPROFILE || homedir();
  const startMenus = [env.ProgramData, env.APPDATA].filter(Boolean).map((root) => join(root!, "Microsoft", "Windows", "Start Menu", "Programs"));
  const desktops = [join(home, "Desktop"), join(home, "OneDrive", "Desktop"), env.PUBLIC ? join(env.PUBLIC, "Desktop") : ""].filter(Boolean);
  // The desktop first: its shortcuts are the ones the owner put there. Then the
  // Store apps, which are few and in use, then the Start menu's long tail.
  const [onDesktop, store, inStartMenu] = await Promise.all([
    Promise.all(desktops.map((d) => filesIn(d, ".lnk", 0))),
    storeApps(),
    Promise.all(startMenus.map((d) => filesIn(d, ".lnk", 3))),
  ]);
  return [...onDesktop.flat().map(stem), ...store, ...inStartMenu.flat().map(stem)];
}

async function macApps(): Promise<string[]> {
  const dirs = ["/Applications", "/Applications/Utilities", "/System/Applications", "/System/Applications/Utilities", join(homedir(), "Applications")];
  const lists = await Promise.all(dirs.map((d) => filesIn(d, ".app", 0)));
  return lists.flat().map(stem);
}

async function linuxApps(): Promise<string[]> {
  const dirs = ["/usr/share/applications", "/usr/local/share/applications", join(homedir(), ".local", "share", "applications")];
  const files = (await Promise.all(dirs.map((d) => filesIn(d, ".desktop", 0)))).flat();
  const names = await Promise.all(files.map(async (f) => {
    try {
      const text = await readFile(f, "utf8");
      if (/^NoDisplay\s*=\s*true/m.test(text)) return null;
      return /^Name\s*=\s*(.+)$/m.exec(text)?.[1] ?? null;
    } catch {
      return null;
    }
  }));
  return names.filter((n): n is string => !!n);
}

/** The apps' spoken names, without repeats, for `platform`. Empty on any other OS. */
export async function readInstalledApps(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  storeApps: () => Promise<string[]> = windowsStoreApps,
): Promise<string[]> {
  const raw = platform === "win32" ? await windowsApps(env, storeApps)
    : platform === "darwin" ? await macApps()
    : platform === "linux" ? await linuxApps()
    : [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const r of raw) {
    const name = spokenAppName(r);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
  }
  return names;
}

let cached: { at: number; names: Promise<string[]> } | null = null;

/** readInstalledApps for this machine, reused for INSTALLED_APPS_TTL_MS. */
export function installedApps(now = Date.now()): Promise<string[]> {
  if (!cached || now - cached.at > INSTALLED_APPS_TTL_MS) cached = { at: now, names: readInstalledApps() };
  return cached.names;
}
