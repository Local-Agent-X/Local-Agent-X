// What stands between the Linux menu entry and the AppImage: a launcher that
// checks the kernel will let Chromium build its sandbox, and the AppArmor
// profile that lets it on a kernel that restricts user namespaces.
//
// When the kernel refuses the sandbox's user namespace, Chromium aborts before
// any of the app's own code runs (proven on Electron 43: no main-process line
// runs, the process dies on a FATAL), so the app cannot explain itself. The
// launcher does instead, with the remedy, and does not start the app. It never
// starts it with --no-sandbox; desktop/src/linux-sandbox-check.ts refuses a
// start that has that flag and gives the same remedy. Where libfuse 2 is
// missing, it starts the AppImage the way that needs none
// (linux-appimage-fuse.mjs).
//
// Where the profile goes, the commands that install it and the check that it
// is loaded come from linux-install.mjs, the installer's copy of
// src/desktop-contract/linux-install.ts, which the app's own dialog reads too.
import { libfuse2LauncherLines } from "./linux-appimage-fuse.mjs";
import {
  APPARMOR_LOADED_PROFILES, APPARMOR_PROFILE_NAME, APPARMOR_PROFILE_TARGET, apparmorProfileCommands,
} from "./linux-install.mjs";
import { USERNS_SYSCTLS } from "./linux-userns.mjs";

const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

/** What Chromium prints when it cannot build its sandbox and refuses to run. */
export const CHROMIUM_SANDBOX_FAILURE = "No usable sandbox|Failed to move to new namespace|SUID sandbox helper|setuid_sandbox_host";

/**
 * A profile that attaches to the installed AppImage and allows it user
 * namespaces, otherwise unconfined: the AppArmor upstream pattern for an app
 * that brings its own sandbox. AppArmor attaches by the path the kernel
 * executes, with every symlink resolved, so `appImage` must be the real path.
 * The AppImage's runtime then executes the app from its FUSE mount or its
 * extracted copy under /tmp. No other profile attaches there, and a process in
 * an unconfined-mode profile keeps that profile across such an exec, so the
 * allowance reaches Chromium. The rolling workflow's smoke-linux-apparmor job
 * checks both ways on Ubuntu 24.04 with the restriction on.
 * Null when the path holds a character AppArmor would read as a pattern or a
 * quote; the remedy is then the machine-wide one.
 */
export function apparmorProfile(appImage) {
  if (/[\u0000-\u001f\u007f"\\*?[\]{}^]/.test(appImage)) return null;
  return [
    "# AppArmor profile for Local Agent X, written by its installer. It lets the",
    "# desktop app's Chromium sandbox create the user namespaces this kernel",
    "# restricts (kernel.apparmor_restrict_unprivileged_userns=1). To install it:",
    ...apparmorProfileCommands("<this file>").split("\n").map((line) => `#   ${line}`),
    "abi <abi/4.0>,",
    "include <tunables/global>",
    "",
    `profile ${APPARMOR_PROFILE_NAME} "${appImage}" flags=(unconfined) {`,
    "  userns,",
    "",
    `  include if exists <local/${APPARMOR_PROFILE_NAME}>`,
    "}",
    "",
  ].join("\n");
}

function reasonFor(sysctl, profileSource) {
  const head = "Local Agent X cannot start: this computer restricts the user namespaces its sandbox needs"
    + ` (${sysctl.setting}), and it will not run without the sandbox.`;
  if (sysctl.restriction === "apparmor" && profileSource) {
    return `${head}\n\nAllow them for Local Agent X with the AppArmor profile its installer wrote:\n${apparmorProfileCommands(profileSource)}`;
  }
  return `${head}\n\nTo allow them for the whole computer:\n${sysctl.lift}`;
}

/** Shown when Chromium refused to start for a reason none of the kernel
 *  settings above explains. `log` holds Chromium's own words. */
export function unexplainedSandboxReason(log) {
  return "Local Agent X cannot start: Chromium's sandbox could not start on this computer, and the app will not run without it."
    + " The launcher found no kernel setting blocking it that is not already allowed for the app, so something else"
    + " refuses it, such as a container's seccomp filter or another security module, or the AppArmor profile is"
    + " installed but did not take effect.\n\n"
    + `Chromium's own message is in ${log}. "When the desktop app does not start" in docs/linux.md says more.`;
}

/** The launcher the menu entry runs. A POSIX sh script, every path baked in. */
export function sandboxLauncherScript({ appImage, profileSource, log }) {
  const checks = USERNS_SYSCTLS.map((sysctl, index) => {
    const extra = sysctl.restriction === "apparmor" ? " && ! profile_loaded" : "";
    const keyword = index === 0 ? "if" : "elif";
    return `${keyword} blocked ${shellQuote(sysctl.path)} ${shellQuote(sysctl.blocked)}${extra}; then\n`
      + `  reason=${shellQuote(reasonFor(sysctl, profileSource))}`;
  });
  return [
    "#!/bin/sh",
    "# Local Agent X launcher, written by its installer",
    "# (scripts/installer/linux-sandbox-gate.mjs). Chromium aborts before the app's",
    "# own code runs when the kernel refuses its sandbox, so this says why first.",
    "# It never starts the app without the sandbox.",
    "blocked() { [ \"$(cat \"$1\" 2>/dev/null)\" = \"$2\" ]; }",
    "# Installed, and loaded where this user can read the kernel's list.",
    "profile_loaded() {",
    `  [ -e ${APPARMOR_PROFILE_TARGET} ] || return 1`,
    `  profiles=$(cat ${APPARMOR_LOADED_PROFILES} 2>/dev/null) || return 0`,
    `  printf '%s\\n' "$profiles" | grep -q '^${APPARMOR_PROFILE_NAME} '`,
    "}",
    "tell() {",
    "  printf '%s\\n' \"$1\" >&2",
    "  if command -v zenity >/dev/null 2>&1; then zenity --error --no-markup --title='Local Agent X' --text=\"$1\"",
    "  elif command -v kdialog >/dev/null 2>&1; then kdialog --title 'Local Agent X' --error \"$1\"",
    "  elif command -v xmessage >/dev/null 2>&1; then xmessage -center \"$1\"",
    "  elif command -v notify-send >/dev/null 2>&1; then notify-send 'Local Agent X' \"$1\"",
    "  fi",
    "}",
    "reason=''",
    ...checks,
    "fi",
    "if [ -n \"$reason\" ]; then",
    "  tell \"$reason\"",
    "  exit 1",
    "fi",
    ...libfuse2LauncherLines(),
    "# Something the checks above cannot see (a container's seccomp filter,",
    "# another security module) can still refuse the sandbox. Then Chromium's",
    "# own message is the only sign, so its errors go to a log, read once the app",
    "# has exited with a failure. The app is never started any other way.",
    "# The log holds the server's error output, so only the user may read it:",
    "# made fresh at 0600 (an older one may be 0644) before the app writes to it; the app's own umask is left alone.",
    `(umask 077 && rm -f ${shellQuote(log)} && : >${shellQuote(log)})`,
    `${shellQuote(appImage)} "$@" 2>${shellQuote(log)}`,
    "status=$?",
    `if [ "$status" -ne 0 ] && grep -Eq ${shellQuote(CHROMIUM_SANDBOX_FAILURE)} ${shellQuote(log)} 2>/dev/null; then`,
    `  cat ${shellQuote(log)} >&2`,
    `  tell ${shellQuote(unexplainedSandboxReason(log))}`,
    "fi",
    "exit \"$status\"",
    "",
  ].join("\n");
}
