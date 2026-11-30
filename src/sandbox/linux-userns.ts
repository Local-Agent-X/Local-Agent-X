// Why the shell cage (bwrap) cannot run on this Linux host, by its actual
// cause: a missing bwrap, or a kernel setting that refuses unprivileged user
// namespaces, which bwrap and the desktop app's Chromium sandbox both need.
// The server's sandbox status (index.ts) reads it here. The installer, which
// runs before anything is built, imports a copy generated from this file
// (scripts/installer/linux-userns.mjs, by scripts/check-installer-copies.mjs),
// so both name the same cause in the same words.
import { readFileSync } from "node:fs";
import { distroInstallCommand } from "./linux-distro.js";

export type UsernsRestriction = "apparmor" | "clone-disabled" | "max-zero";

export interface UsernsSysctl {
  restriction: UsernsRestriction;
  /** Where the kernel shows it. */
  path: string;
  /** The value that refuses user namespaces. */
  blocked: string;
  setting: string;
  /** The command that lifts it machine-wide. */
  lift: string;
}

function readText(path: string): string | null {
  try { return readFileSync(path, "utf-8").trim(); } catch { return null; }
}

/** Each kernel setting that can refuse unprivileged user namespaces: where it
 *  is read, the value that refuses them, its name, and the command that lifts
 *  it machine-wide. The desktop launcher checks the same list
 *  (scripts/installer/linux-sandbox-gate.mjs). */
export const USERNS_SYSCTLS: readonly UsernsSysctl[] = [
  // Ubuntu 23.10+: a user namespace needs an AppArmor profile that allows it.
  { restriction: "apparmor", path: "/proc/sys/kernel/apparmor_restrict_unprivileged_userns", blocked: "1",
    setting: "kernel.apparmor_restrict_unprivileged_userns=1", lift: "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0" },
  // Debian's older patch, and hardened kernels.
  { restriction: "clone-disabled", path: "/proc/sys/kernel/unprivileged_userns_clone", blocked: "0",
    setting: "kernel.unprivileged_userns_clone=0", lift: "sudo sysctl -w kernel.unprivileged_userns_clone=1" },
  { restriction: "max-zero", path: "/proc/sys/user/max_user_namespaces", blocked: "0",
    setting: "user.max_user_namespaces=0", lift: "sudo sysctl -w user.max_user_namespaces=15000" },
];

/** The kernel setting that refuses unprivileged user namespaces here, or null
 *  when none does. Null does not prove one can be made: a container's seccomp
 *  filter, for one, is not visible from inside it. */
export function linuxUsernsRestriction({ read = readText }: { read?: (path: string) => string | null } = {}): UsernsRestriction | null {
  return USERNS_SYSCTLS.find(({ path, blocked }) => read(path) === blocked)?.restriction ?? null;
}

/** How this distro installs bubblewrap, from /etc/os-release's ID and
 *  ID_LIKE. Printed for the user to run; nothing here runs sudo. */
export function bubblewrapInstallCommand(options: { osRelease?: string } = {}): string {
  const name = "bubblewrap";
  return distroInstallCommand({ apt: name, dnf: name, pacman: name, zypper: name, apk: name },
    "the bubblewrap package from your distribution", options);
}

export interface BwrapCauseFacts {
  /** A bwrap the cage would use: one this user cannot write (trusted-executable.ts). */
  bwrapInstalled: boolean;
  restriction: UsernsRestriction | null;
  osRelease?: string;
  /** bwrap binaries on PATH that this user can write, which the cage never
   *  uses: one planted from inside the cage would become the cage. */
  untrusted?: readonly string[];
}

/**
 * Why bwrap cannot build the cage, as one clause: not installed where the
 * cage takes it from (with this distro's install command), a named kernel
 * setting (with the command that lifts it machine-wide; docs/linux.md gives
 * the narrower AppArmor profile), or neither visible, as inside a container.
 */
export function bwrapUnavailableCause({ bwrapInstalled, restriction, osRelease, untrusted = [] }: BwrapCauseFacts): string {
  if (!bwrapInstalled) {
    const skipped = untrusted.length === 0 ? ""
      : `${untrusted.join(", ")} ${untrusted.length === 1 ? "is" : "are"} writable by this user, so the cage never uses ${untrusted.length === 1 ? "it" : "them"}; `;
    return `bubblewrap (bwrap) is not installed in a system directory (${skipped}to install it: ${bubblewrapInstallCommand(osRelease === undefined ? {} : { osRelease })})`;
  }
  const sysctl = USERNS_SYSCTLS.find((entry) => entry.restriction === restriction);
  if (!sysctl) return "bwrap is installed but could not build the cage here (inside a container, its seccomp profile usually refuses user namespaces)";
  const who = restriction === "apparmor" ? "Ubuntu's AppArmor restricts unprivileged user namespaces" : "the kernel refuses unprivileged user namespaces";
  return `${who} (${sysctl.setting}), so bwrap cannot build the cage (to lift it: ${sysctl.lift})`;
}
