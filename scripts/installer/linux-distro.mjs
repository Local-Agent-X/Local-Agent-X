// GENERATED from src/sandbox/linux-distro.ts by scripts/check-installer-copies.mjs --sync. Do not edit.
// Which Linux distribution this is, from /etc/os-release, and how it installs a
// package. The server names the command in Settings → Security; the installer,
// which imports a copy generated from this file (scripts/installer/linux-distro.mjs,
// by scripts/check-installer-copies.mjs), prints it. Anything that needs sudo
// is the user's to run, never this code's.
import { readFileSync } from "node:fs";
export function readOsRelease() {
    try {
        return readFileSync("/etc/os-release", "utf-8");
    }
    catch {
        return "";
    }
}
export function osReleaseFacts(osRelease = readOsRelease()) {
    const field = (name) => osRelease.match(new RegExp(`^${name}=["']?([^"'\\n]*)`, "m"))?.[1]?.toLowerCase() ?? "";
    return {
        ids: [field("ID"), ...field("ID_LIKE").split(/\s+/)].filter(Boolean),
        versionId: field("VERSION_ID"),
    };
}
const PACKAGE_MANAGERS = [
    { manager: "apt", ids: ["ubuntu", "debian", "linuxmint", "pop", "elementary", "raspbian"], install: "sudo apt install" },
    { manager: "dnf", ids: ["fedora", "rhel", "centos", "rocky", "almalinux", "ol", "amzn"], install: "sudo dnf install" },
    { manager: "pacman", ids: ["arch", "manjaro", "endeavouros"], install: "sudo pacman -S" },
    { manager: "zypper", ids: ["opensuse", "opensuse-leap", "opensuse-tumbleweed", "sles", "suse"], install: "sudo zypper install" },
    { manager: "apk", ids: ["alpine"], install: "sudo apk add" },
];
/**
 * The command that installs a package here. `packages` maps a package manager
 * (apt, dnf, pacman, zypper, apk) to the package's name under it, or to a
 * function of the os-release facts when the name depends on the release. An
 * unknown distribution gets `fallback`.
 */
export function distroInstallCommand(packages, fallback, { osRelease } = {}) {
    const facts = osReleaseFacts(osRelease === undefined ? readOsRelease() : osRelease);
    for (const id of facts.ids) {
        const entry = PACKAGE_MANAGERS.find((candidate) => candidate.ids.includes(id));
        const name = entry && packages[entry.manager];
        if (!entry || !name)
            continue;
        return `${entry.install} ${typeof name === "function" ? name(facts) : name}`;
    }
    return fallback;
}
