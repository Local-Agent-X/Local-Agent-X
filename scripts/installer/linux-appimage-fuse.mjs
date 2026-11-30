// The AppImage's runtime mounts the app with libfuse 2 (libfuse.so.2), which
// stock Ubuntu 22.04 and later no longer install: they ship fuse3 only. Without
// it the AppImage prints "AppImages require FUSE to run" and exits, and from a
// menu entry nothing appears at all.
//
// The same runtime can instead extract itself to a temporary directory and run
// from there when APPIMAGE_EXTRACT_AND_RUN=1 is set. It still sets APPIMAGE to
// the AppImage's own path, which is what electron-updater replaces on an
// update, and the variable passes on to the AppImage the updater restarts.
// Proven with the runtime of a real Local-Agent-X-Desktop-0.5.16-linux-x64
// AppImage on Ubuntu 26.04 without libfuse2. It costs an extraction on every
// start, so the installer also prints the command that installs libfuse 2.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { distroInstallCommand } from "./linux-distro.mjs";

export const LIBFUSE2_DIRECTORIES = [
  "/lib/x86_64-linux-gnu", "/usr/lib/x86_64-linux-gnu", "/lib64", "/usr/lib64", "/lib", "/usr/lib",
];

/** Whether the dynamic linker can find libfuse.so.2: ldconfig's cache first,
 *  then the usual library directories (ldconfig is not on every user's PATH). */
export function libfuse2Present({ spawnSync, exists = existsSync }) {
  for (const ldconfig of ["ldconfig", "/sbin/ldconfig", "/usr/sbin/ldconfig"]) {
    const result = spawnSync(ldconfig, ["-p"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    if (result.error || result.status !== 0) continue;
    if (/^\s*libfuse\.so\.2\s/m.test(String(result.stdout || ""))) return true;
    break;
  }
  return LIBFUSE2_DIRECTORIES.some((directory) => exists(join(directory, "libfuse.so.2")));
}

/** Ubuntu 24.04 and Debian 13 renamed the package for the 64-bit time_t move. */
function aptLibfuse2({ ids, versionId }) {
  const release = Number.parseFloat(versionId);
  if (ids[0] === "ubuntu" && Number.isFinite(release)) return release >= 24.04 ? "libfuse2t64" : "libfuse2";
  if (ids[0] === "debian" && Number.isFinite(release)) return release >= 13 ? "libfuse2t64" : "libfuse2";
  return "libfuse2t64 (libfuse2 before Ubuntu 24.04 or Debian 13)";
}

export function libfuse2InstallCommand(options = {}) {
  return distroInstallCommand(
    { apt: aptLibfuse2, dnf: "fuse-libs", pacman: "fuse2", zypper: "libfuse2", apk: "fuse" },
    "your distribution's libfuse 2 package (libfuse.so.2)",
    options,
  );
}

/** The launcher's shell lines: set APPIMAGE_EXTRACT_AND_RUN=1 when libfuse.so.2
 *  cannot be found, unless the user set it themselves. */
export function libfuse2LauncherLines() {
  const directories = LIBFUSE2_DIRECTORIES.join(" ");
  return [
    "has_libfuse2() {",
    "  for ldconfig in ldconfig /sbin/ldconfig /usr/sbin/ldconfig; do",
    "    if command -v \"$ldconfig\" >/dev/null 2>&1; then",
    "      \"$ldconfig\" -p 2>/dev/null | grep -q '^[[:space:]]*libfuse\\.so\\.2[[:space:]]' && return 0",
    "      break",
    "    fi",
    "  done",
    `  for dir in ${directories}; do [ -e "$dir/libfuse.so.2" ] && return 0; done`,
    "  return 1",
    "}",
    "if [ -z \"${APPIMAGE_EXTRACT_AND_RUN:-}\" ] && ! has_libfuse2; then",
    "  # No libfuse 2: the AppImage extracts itself and runs from the copy.",
    "  export APPIMAGE_EXTRACT_AND_RUN=1",
    "fi",
  ];
}
