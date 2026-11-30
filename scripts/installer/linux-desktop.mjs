// The Linux desktop app: one AppImage in the user's own data directory, the
// launcher the menu entry runs (linux-sandbox-gate.mjs), a menu entry and an
// icon. Everything lives under ~/.local/share, so nothing here needs root.
// scripts/uninstall/lax-uninstall.sh removes these same paths.
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { acquireDesktopPackage, DesktopPackageUnavailable } from "./desktop-package.mjs";
import { assertUninstallRegistration, stableUninstallerPath } from "./uninstall-registration.mjs";
import { libfuse2InstallCommand, libfuse2Present } from "./linux-appimage-fuse.mjs";
import {
  apparmorProfileCommands, apparmorProfileLoaded, linuxInstallLayout, readLinuxInstalledVersion, writeLinuxInstalledVersion,
} from "./linux-install.mjs";
import { apparmorProfile, sandboxLauncherScript } from "./linux-sandbox-gate.mjs";
import { linuxUsernsRestriction, USERNS_SYSCTLS } from "./linux-userns.mjs";

const NOT_INSTALLED = { appInstalled: false, appBuildPath: null };

export function linuxDesktopPaths(home = homedir()) {
  const share = join(home, ".local", "share");
  // The AppImage, its version file and the AppArmor profile, where the app
  // finds them too (src/desktop-contract/linux-install.ts). The installer
  // writes the version of the AppImage it places; the app, when it starts as
  // that AppImage, writes its own, so after an in-app update the file still
  // names the version on disk.
  const { appDirectory, appImage, installedVersion, apparmorProfile } = linuxInstallLayout(home);
  const applicationsDirectory = join(share, "applications");
  return {
    appDirectory,
    appImage,
    installedVersion,
    launcher: join(appDirectory, "launch"),
    // Chromium's errors from the last start through the launcher.
    launchLog: join(appDirectory, "launch.log"),
    apparmorProfile,
    applicationsDirectory,
    desktopEntry: join(applicationsDirectory, "local-agent-x.desktop"),
    icon: join(share, "icons", "local-agent-x.png"),
  };
}

/** Only an x64 AppImage is built; arm64 Linux runs the server without the app. */
export function linuxDesktopSupported(arch) {
  return arch === "x64";
}

function refuseControlCharacters(value) {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Path has a control character: ${JSON.stringify(value)}`);
  return value;
}

/**
 * One Exec argument, quoted per the Desktop Entry spec: inside double quotes
 * `"`, `` ` ``, `$` and `\` take a backslash, `%` doubles (it starts a field
 * code), and the whole value then gets the spec's string escaping, which
 * doubles every backslash. A home directory with a space or a `$` stays one
 * literal argument; nothing in it is read by a shell.
 */
export function desktopExecArgument(path) {
  const quoted = `"${refuseControlCharacters(path).replace(/%/g, "%%").replace(/[\\"`$]/g, "\\$&")}"`;
  return quoted.replace(/\\/g, "\\\\");
}

export function linuxDesktopEntry({ exec, icon }) {
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=Local Agent X",
    "Comment=Your local AI agent",
    `Exec=${desktopExecArgument(exec)}`,
    ...(icon ? [`Icon=${refuseControlCharacters(icon).replace(/\\/g, "\\\\")}`] : []),
    "Terminal=false",
    // The window class Electron gives the app (the AppImage's own entry names
    // the same), so a dock ties the running window to this entry.
    "StartupWMClass=Local Agent X",
    "Categories=Development;",
    "",
  ].join("\n");
}

/** Write next to the target, then rename over it: a reader never sees half a
 *  file, and a running AppImage keeps the inode it was started from. */
function replaceFile(target, write, mode) {
  const staged = `${target}.partial`;
  rmSync(staged, { force: true });
  try {
    write(staged);
    chmodSync(staged, mode);
    renameSync(staged, target);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

/** `acquired` is null when the installed AppImage stays: only the files
 *  around it are written again. */
function placeDesktopFiles({ acquired, sourceRoot, paths, reporter }) {
  mkdirSync(paths.appDirectory, { recursive: true, mode: 0o755 });
  if (acquired) {
    replaceFile(paths.appImage, (staged) => copyFileSync(acquired.packagePath, staged), 0o755);
    writeLinuxInstalledVersion(paths.installedVersion, acquired.version);
  }
  const iconSource = join(sourceRoot, "public", "icon.png");
  let icon = null;
  if (existsSync(iconSource)) {
    mkdirSync(join(paths.icon, ".."), { recursive: true });
    replaceFile(paths.icon, (staged) => copyFileSync(iconSource, staged), 0o644);
    icon = paths.icon;
  } else reporter.warn(`No app icon at ${iconSource}; the menu entry shows a generic one.`);
  const profile = apparmorProfile(join(realpathSync(paths.appDirectory), basename(paths.appImage)));
  if (profile) replaceFile(paths.apparmorProfile, (staged) => writeFileSync(staged, profile), 0o644);
  else rmSync(paths.apparmorProfile, { force: true });
  const launcher = sandboxLauncherScript({
    appImage: paths.appImage, profileSource: profile ? paths.apparmorProfile : null, log: paths.launchLog,
  });
  replaceFile(paths.launcher, (staged) => writeFileSync(staged, launcher), 0o755);
  mkdirSync(paths.applicationsDirectory, { recursive: true });
  const entry = linuxDesktopEntry({ exec: paths.launcher, icon });
  replaceFile(paths.desktopEntry, (staged) => writeFileSync(staged, entry), 0o644);
}

/** The installed AppImage's version, while it is still there: the one the
 *  installer placed, or the one the app last started as after updating itself. */
export function installedLinuxDesktopVersion(paths) {
  if (!existsSync(paths.appImage)) return null;
  return readLinuxInstalledVersion(paths.installedVersion);
}

/** Menus that cache entries (GNOME's, KDE's) pick the new one up at once. */
export function refreshDesktopDatabase(processes, applicationsDirectory) {
  const result = processes.spawnSync("update-desktop-database", [applicationsDirectory], { stdio: "ignore" });
  return result.status === 0;
}

/** Ubuntu 23.10+: until user namespaces are allowed for the app, its launcher
 *  says so instead of starting it. Say it now too, with the commands; they
 *  need sudo, so the user runs them. */
function warnIfSandboxRestricted({ reporter, paths, readSysctl, profileLoaded = apparmorProfileLoaded }) {
  if (linuxUsernsRestriction(readSysctl ? { read: readSysctl } : {}) !== "apparmor") return;
  if (profileLoaded()) return;
  const fix = existsSync(paths.apparmorProfile)
    ? `allow them for the app with the AppArmor profile the installer wrote:\n${apparmorProfileCommands(paths.apparmorProfile)}`
    : `allow them for the whole computer:\n${USERNS_SYSCTLS.find((entry) => entry.restriction === "apparmor").lift}`;
  reporter.warn(`This computer restricts the user namespaces the desktop app's sandbox needs (kernel.apparmor_restrict_unprivileged_userns=1), so the app will say so instead of starting. To ${fix}`);
}

/** Stock Ubuntu 22.04+ has no libfuse 2. The launcher still starts the app
 *  (it extracts itself on each start instead); say how to make starts fast. */
function warnIfNoLibfuse2({ reporter, processes, osRelease }) {
  if (libfuse2Present({ spawnSync: processes.spawnSync })) return;
  reporter.warn("This system has no libfuse 2 (libfuse.so.2), which the AppImage uses to mount itself, so the app will extract itself on every start, which is slower."
    + ` To install it: ${libfuse2InstallCommand(osRelease === undefined ? {} : { osRelease })}`);
}

export async function installLinuxDesktop(context) {
  const { reporter, processes, env = process.env, arch = process.arch, temporaryRoot } = context;
  if (env.LAX_SKIP_APP) return NOT_INSTALLED;
  if (!linuxDesktopSupported(arch)) {
    reporter.warn(`There is no Linux desktop app for ${arch} yet. The server runs without it: \`npm start\` in ${context.installRoot || process.cwd()}.`);
    return NOT_INSTALLED;
  }
  const home = context.homeDirectory || homedir();
  const sourceRoot = context.installRoot || process.cwd();
  const paths = linuxDesktopPaths(home);
  const installed = installedLinuxDesktopVersion(paths);
  reporter.log("Downloading the Local Agent X desktop app (AppImage)…");
  let acquired = null;
  try {
    acquired = await acquireDesktopPackage({
      platform: "linux", arch, fetchImpl: context.fetchImpl || globalThis.fetch, temporaryRoot,
      retryDelayMs: context.retryDelayMs, notOlderThan: installed,
    });
  } catch (error) {
    // A feed with nothing to take leaves the install headless, or keeps the
    // app already installed. Anything else (a SHA-512 mismatch, metadata that
    // does not parse) is a refusal.
    if (!(error instanceof DesktopPackageUnavailable)) {
      reporter.fail(`Desktop app download failed: ${error.message}`);
      return NOT_INSTALLED;
    }
    if (!existsSync(paths.appImage)) {
      reporter.degrade(`Desktop app not installed: ${error.message.replace(/\.$/, "")}`);
      return NOT_INSTALLED;
    }
    reporter.warn(`${error.message} Keeping the installed Local Agent X${installed ? ` ${installed}` : ""}.`);
  }
  try {
    placeDesktopFiles({ acquired, sourceRoot, paths, reporter });
  } catch (error) {
    reporter.fail(`Could not install the desktop app to ${paths.appDirectory}: ${error.message}`);
    return NOT_INSTALLED;
  } finally {
    acquired?.cleanup();
  }
  refreshDesktopDatabase(processes, paths.applicationsDirectory);
  if (acquired) reporter.ok(`Local Agent X ${acquired.version} installed to ${paths.appImage}, with a menu entry`);
  warnIfSandboxRestricted({ reporter, paths, readSysctl: context.readSysctl });
  warnIfNoLibfuse2({ reporter, processes, osRelease: context.osRelease });
  const registration = assertUninstallRegistration({ sourceRoot, env, home, log: (message) => reporter.warn(message) });
  if (registration.staged) reporter.ok(`Uninstaller staged: bash ${stableUninstallerPath("linux", home)}`);
  return { appInstalled: true, appBuildPath: paths.appImage };
}
