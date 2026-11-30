import { describe, expect, it } from "vitest";
import { libfuse2InstallCommand, libfuse2Present } from "../scripts/installer/linux-appimage-fuse.mjs";
import { bubblewrapInstallCommand } from "../scripts/installer/linux-userns.mjs";

type Spawn = (command: string, args: string[]) => { status: number | null; stdout?: string; error?: Error };

const LDCONFIG_WITH = "1234 libs found in cache\n\tlibfuse.so.2 (libc6,x86-64) => /lib/x86_64-linux-gnu/libfuse.so.2\n";
const LDCONFIG_WITHOUT = "1234 libs found in cache\n\tlibfuse3.so.4 (libc6,x86-64) => /usr/lib/x86_64-linux-gnu/libfuse3.so.4\n";
const notFound: Spawn = () => ({ status: null, error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) });

describe("libfuse 2, which the AppImage mounts itself with", () => {
  it("is found in ldconfig's cache", () => {
    expect(libfuse2Present({ spawnSync: () => ({ status: 0, stdout: LDCONFIG_WITH }), exists: () => false })).toBe(true);
  });

  it("is not mistaken for libfuse3, which stock Ubuntu 22.04+ ships instead", () => {
    expect(libfuse2Present({ spawnSync: () => ({ status: 0, stdout: LDCONFIG_WITHOUT }), exists: () => false })).toBe(false);
  });

  it("is looked for in /sbin when ldconfig is not on PATH, then in the library directories", () => {
    const tried: string[] = [];
    const spawnSync: Spawn = (command) => {
      tried.push(command);
      return command === "/sbin/ldconfig" ? { status: 0, stdout: LDCONFIG_WITH } : notFound(command, []);
    };
    expect(libfuse2Present({ spawnSync, exists: () => false })).toBe(true);
    expect(tried).toEqual(["ldconfig", "/sbin/ldconfig"]);
    expect(libfuse2Present({ spawnSync: notFound, exists: (path) => path.replace(/\\/g, "/") === "/usr/lib64/libfuse.so.2" })).toBe(true);
    expect(libfuse2Present({ spawnSync: notFound, exists: () => false })).toBe(false);
  });
});

describe("the command that installs libfuse 2, printed for the user to run", () => {
  it.each([
    ['ID=ubuntu\nVERSION_ID="22.04"\n', "sudo apt install libfuse2"],
    ['ID=ubuntu\nVERSION_ID="24.04"\n', "sudo apt install libfuse2t64"],
    ['ID=ubuntu\nVERSION_ID="26.04"\n', "sudo apt install libfuse2t64"],
    ['ID=debian\nVERSION_ID="12"\n', "sudo apt install libfuse2"],
    ['ID=debian\nVERSION_ID="13"\n', "sudo apt install libfuse2t64"],
    ['ID=linuxmint\nID_LIKE="ubuntu debian"\nVERSION_ID="22"\n', "sudo apt install libfuse2t64 (libfuse2 before Ubuntu 24.04 or Debian 13)"],
    ['ID=fedora\nVERSION_ID=41\n', "sudo dnf install fuse-libs"],
    ["ID=arch\n", "sudo pacman -S fuse2"],
    ['ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n', "sudo zypper install libfuse2"],
    ["ID=alpine\n", "sudo apk add fuse"],
    ["ID=nixos\n", "your distribution's libfuse 2 package (libfuse.so.2)"],
  ])("%j: %s", (osRelease, command) => {
    expect(libfuse2InstallCommand({ osRelease })).toBe(command);
  });

  it("shares its distro table with the bubblewrap command", () => {
    expect(bubblewrapInstallCommand({ osRelease: 'ID=pop\nID_LIKE="ubuntu debian"\n' })).toBe("sudo apt install bubblewrap");
    expect(bubblewrapInstallCommand({ osRelease: "" })).toBe("the bubblewrap package from your distribution");
  });
});
