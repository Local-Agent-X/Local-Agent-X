/**
 * Linux: the app never runs with Chromium's sandbox off.
 *
 * Two ways a Linux start can lack the sandbox, and only one reaches this code:
 *  - The kernel refuses the user namespace the sandbox needs (Ubuntu 23.10+
 *    restricts them through AppArmor). Chromium then aborts before any of the
 *    app's JavaScript runs, so nothing here can see it. The launcher the
 *    installer writes (scripts/installer/linux-desktop.mjs) checks that first
 *    and shows the same remedy as below.
 *  - The app was started with --no-sandbox. Chromium starts, unsandboxed, and
 *    this check refuses it: a dialog says why and what to do, then the app
 *    quits. electron-builder's own menu entry inside the AppImage adds that
 *    flag, so an AppImage integration tool that copies it out starts the app
 *    this way. Never relaunch with or without the flag: the user decides.
 */
import { app, dialog } from "electron";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

// Where the installer writes the AppArmor profile, the commands that install
// it and the check that it is loaded: one source, shared with the installer's
// launcher (src/desktop-contract/linux-install.ts).
import { apparmorProfileCommands, apparmorProfileLoaded, linuxInstallLayout } from "./contract/linux-install";

const APPARMOR_USERNS_SYSCTL = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

export interface LinuxSandboxFacts {
  platform: NodeJS.Platform;
  /** Chromium was told --no-sandbox. */
  sandboxDisabled: boolean;
  /** kernel.apparmor_restrict_unprivileged_userns=1 */
  apparmorRestricted: boolean;
  /** The AppArmor profile is installed (and loaded, where that can be read). */
  apparmorProfileInstalled: boolean;
  /** The installer's copy of the profile, when it wrote one. */
  apparmorProfileSource: string | null;
}

export interface LinuxSandboxRefusal {
  message: string;
  detail: string;
}

/** What to tell the user before quitting, or null to start normally. */
export function linuxSandboxRefusal(facts: LinuxSandboxFacts): LinuxSandboxRefusal | null {
  if (facts.platform !== "linux" || !facts.sandboxDisabled) return null;
  const parts = [
    "It was started with --no-sandbox, which turns off Chromium's sandbox for every page the app shows, the agent's browser included. "
      + "An AppImage integration tool, or a menu entry copied out of the AppImage, adds that flag.",
    "Start Local Agent X from the menu entry its installer wrote, or run the AppImage with no flags.",
  ];
  if (facts.apparmorRestricted && !facts.apparmorProfileInstalled) {
    parts.push(
      "This computer restricts the user namespaces the sandbox needs (kernel.apparmor_restrict_unprivileged_userns=1). "
        + (facts.apparmorProfileSource
          ? `Allow them for Local Agent X with the AppArmor profile its installer wrote:\n${apparmorProfileCommands(facts.apparmorProfileSource)}`
          : "Re-run the installer, which writes an AppArmor profile for the app and prints the commands that install it."),
    );
  }
  return { message: "Local Agent X will not start with its sandbox turned off", detail: parts.join("\n\n") };
}

function readLinuxSandboxFacts(): LinuxSandboxFacts {
  let restricted = false;
  try { restricted = readFileSync(APPARMOR_USERNS_SYSCTL, "utf-8").trim() === "1"; } catch { /* no AppArmor knob */ }
  const source = linuxInstallLayout(homedir()).apparmorProfile;
  return {
    platform: process.platform,
    sandboxDisabled: app.commandLine.hasSwitch("no-sandbox"),
    apparmorRestricted: restricted,
    apparmorProfileInstalled: apparmorProfileLoaded(),
    apparmorProfileSource: existsSync(source) ? source : null,
  };
}

/**
 * Called from main before anything else listens for ready. Returns true when
 * this start is refused: the caller then starts nothing, and on ready the
 * dialog shows and the app exits. False on every other platform and start.
 */
export function refuseUnsandboxedLinuxStart(facts?: LinuxSandboxFacts): boolean {
  if (!facts && process.platform !== "linux") return false;
  const refusal = linuxSandboxRefusal(facts ?? readLinuxSandboxFacts());
  if (!refusal) return false;
  console.error(`[desktop] ${refusal.message}\n${refusal.detail}`);
  app.once("ready", () => {
    dialog.showMessageBoxSync({ type: "error", title: "Local Agent X", message: refusal.message, detail: refusal.detail, buttons: ["Quit"] });
    app.exit(1);
  });
  return true;
}
