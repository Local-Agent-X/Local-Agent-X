import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NODE_PORTABLE_VERSION } from "../scripts/installer/contract.mjs";
import {
  bubblewrapInstallCommand, bwrapUnavailableCause, linuxUsernsRestriction,
} from "../scripts/installer/linux-userns.mjs";
import { checkLinuxSandbox } from "../scripts/installer/prerequisite-steps.mjs";
import { runtimeNodeEnv } from "../scripts/installer/process-tools.mjs";
import { verifyInstallStep } from "../scripts/installer/step-verification.mjs";

const APPARMOR = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const CLONE = "/proc/sys/kernel/unprivileged_userns_clone";
const MAX = "/proc/sys/user/max_user_namespaces";
const sysctls = (values: Record<string, string>) => (path: string) => values[path] ?? null;

describe("user namespace restriction", () => {
  it.each([
    [{}, null],
    [{ [APPARMOR]: "0", [MAX]: "63000" }, null],
    [{ [APPARMOR]: "1" }, "apparmor"],
    [{ [CLONE]: "0" }, "clone-disabled"],
    [{ [MAX]: "0" }, "max-zero"],
  ])("reads %j as %s", (values, expected) => {
    expect(linuxUsernsRestriction({ read: sysctls(values) })).toBe(expected);
  });
});

describe("bubblewrap install command per distro", () => {
  it.each([
    ['ID=ubuntu\nID_LIKE=debian\n', "sudo apt install bubblewrap"],
    ['ID=linuxmint\nID_LIKE="ubuntu debian"\n', "sudo apt install bubblewrap"],
    ['ID="fedora"\n', "sudo dnf install bubblewrap"],
    ['ID="rocky"\nID_LIKE="rhel centos fedora"\n', "sudo dnf install bubblewrap"],
    ["ID=arch\n", "sudo pacman -S bubblewrap"],
    ['ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n', "sudo zypper install bubblewrap"],
    ["ID=alpine\n", "sudo apk add bubblewrap"],
    ["ID=nixos\n", "the bubblewrap package from your distribution"],
    ["", "the bubblewrap package from your distribution"],
  ])("%j -> %s", (osRelease, command) => {
    expect(bubblewrapInstallCommand({ osRelease })).toBe(command);
  });
});

describe("the cage's unavailable cause names what is actually wrong", () => {
  it("names a missing bwrap with the distro's install command", () => {
    expect(bwrapUnavailableCause({ bwrapInstalled: false, restriction: "apparmor", osRelease: "ID=fedora\n" }))
      .toBe("bubblewrap (bwrap) is not installed in a system directory (to install it: sudo dnf install bubblewrap)");
  });

  it.each([
    ["apparmor", /Ubuntu's AppArmor .*kernel\.apparmor_restrict_unprivileged_userns=1.*sudo sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0/],
    ["clone-disabled", /kernel\.unprivileged_userns_clone=0.*sudo sysctl -w kernel\.unprivileged_userns_clone=1/],
    ["max-zero", /user\.max_user_namespaces=0.*sudo sysctl -w user\.max_user_namespaces=/],
    [null, /installed but could not build the cage here .*container/],
  ] as const)("installed bwrap blocked by %s", (restriction, expected) => {
    expect(bwrapUnavailableCause({ bwrapInstalled: true, restriction })).toMatch(expected);
  });
});

function sandboxCheck(
  probe: { status: number | null },
  values: Record<string, string> = {},
  bwrap: { path: string | null; rejected: string[] } = { path: "/usr/bin/bwrap", rejected: [] },
) {
  const lines: string[] = [];
  const commands: string[] = [];
  const asked: Array<string | undefined> = [];
  const reporter = {
    step: () => true, stepDone: () => {},
    ok: (m: string) => lines.push(`ok ${m}`), warn: (m: string) => lines.push(`warn ${m}`),
  };
  const processes = { spawnSync: (cmd: string) => { commands.push(cmd); return probe; } };
  const resolveBwrap = (pathEnv: string | undefined) => { asked.push(pathEnv); return bwrap; };
  checkLinuxSandbox({
    reporter, processes, readSysctl: sysctls(values), osRelease: "ID=ubuntu\n",
    env: { PATH: "/home/ada/bin:/usr/bin" }, resolveBwrap,
  });
  return { lines, commands, asked };
}

describe("installer's Linux sandbox check", () => {
  it("says the cage works when the bwrap the server would use runs the probe", () => {
    const { lines, commands, asked } = sandboxCheck({ status: 0 });
    expect(lines).toEqual(["ok bubblewrap works: shell commands will run in the kernel cage"]);
    expect(commands).toEqual(["/usr/bin/bwrap"]);
    expect(asked).toEqual(["/home/ada/bin:/usr/bin"]);
  });

  it("prints the distro's install command for a missing bwrap and runs nothing", () => {
    const { lines, commands } = sandboxCheck({ status: 0 }, {}, { path: null, rejected: [] });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^warn The shell cage is unavailable: bubblewrap \(bwrap\) is not installed in a system directory \(to install it: sudo apt install bubblewrap\)/);
    expect(commands).toEqual([]);
  });

  it("never reports a bwrap this user can write as working: the server's cage does not use it", () => {
    const { lines, commands } = sandboxCheck({ status: 0 }, {}, { path: null, rejected: ["/home/ada/bin/bwrap"] });
    expect(commands).toEqual([]);
    expect(lines).toEqual([
      "warn The shell cage is unavailable: bubblewrap (bwrap) is not installed in a system directory (/home/ada/bin/bwrap is writable by this user, so the cage never uses it; to install it: sudo apt install bubblewrap). Until then the app runs shell commands unconfined and says so in Settings → Security.",
    ]);
  });

  it("by default finds bwrap by the server's own rule, and skips one in a directory this user can write", () => {
    // scripts/installer/trusted-executable.mjs is generated from the server's
    // src/sandbox/trusted-executable.ts (test/installer-copies.test.ts).
    const bin = mkdtempSync(join(tmpdir(), "lax-user-bin-"));
    try {
      writeFileSync(join(bin, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const lines: string[] = [];
      const commands: string[] = [];
      checkLinuxSandbox({
        reporter: { step: () => true, stepDone: () => {}, ok: (m: string) => lines.push(`ok ${m}`), warn: (m: string) => lines.push(`warn ${m}`) },
        processes: { spawnSync: (cmd: string) => { commands.push(cmd); return { status: 0 }; } },
        readSysctl: sysctls({}), osRelease: "ID=ubuntu\n", env: { PATH: bin },
      });
      if (typeof process.getuid === "function" && process.getuid() === 0) return; // root trusts every bwrap
      expect(commands).toEqual([]);
      expect(lines).toEqual([expect.stringContaining(`(${join(bin, "bwrap")} is writable by this user, so the cage never uses it;`)]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("names the AppArmor restriction when it stops bwrap, and says the desktop app needs it too", () => {
    const { lines } = sandboxCheck({ status: 1 }, { [APPARMOR]: "1" });
    expect(lines[0]).toMatch(/^warn The shell cage is unavailable: Ubuntu's AppArmor restricts/);
    expect(lines[1]).toMatch(/^warn .*desktop app's Chromium sandbox also needs/);
  });

  it("still reports the AppArmor restriction when an AppArmor profile lets bwrap through", () => {
    const { lines } = sandboxCheck({ status: 0 }, { [APPARMOR]: "1" });
    expect(lines[0]).toMatch(/^ok bubblewrap works/);
    expect(lines[1]).toMatch(/kernel\.apparmor_restrict_unprivileged_userns=1/);
  });

  it("is re-run on resume rather than trusted", () => {
    expect(verifyInstallStep("bwrap", { platform: "linux", processes: {} })).toBe("absent");
  });
});

describe("npm on Linux", () => {
  it("skips onnxruntime-node's CUDA download, whose 404 failed npm ci on every Linux x64 install", () => {
    expect(runtimeNodeEnv("linux", { PATH: "/usr/bin" })?.ONNXRUNTIME_NODE_INSTALL_CUDA).toBe("skip");
    expect(runtimeNodeEnv("linux", { PATH: "/usr/bin", ONNXRUNTIME_NODE_INSTALL_CUDA: "v12" })?.ONNXRUNTIME_NODE_INSTALL_CUDA).toBe("v12");
    expect(runtimeNodeEnv("darwin", { PATH: "/usr/bin" })).not.toHaveProperty("ONNXRUNTIME_NODE_INSTALL_CUDA");
  });
});

describe("install.sh on Linux", () => {
  const script = readFileSync(join(process.cwd(), "install.sh"), "utf-8");

  it("provisions the official Node build into ~/.lax/runtime on Linux as on macOS, checked against SHASUMS256", () => {
    expect(script).toContain(`NODE_VER="${NODE_PORTABLE_VERSION}"`);
    expect(script).toMatch(/Linux\) platform=linux; sum_tool="sha256sum"/);
    expect(script).toMatch(/Darwin\) platform=darwin; sum_tool="shasum -a 256"/);
    expect(script).toContain('rt="$HOME/.lax/runtime"');
    expect(script).toContain("SHASUMS256.txt");
    expect(script).toContain('tmp="$(mktemp -d)"');
  });

  it("keeps NodeSource only as the apt fallback after the official download, and says it asks for sudo", () => {
    const managed = script.indexOf("provision_managed_node\n");
    const nodesource = script.indexOf("deb.nodesource.com");
    expect(managed).toBeGreaterThan(0);
    expect(nodesource).toBeGreaterThan(managed);
    expect(script.slice(0, nodesource)).toMatch(/elif command -v apt-get[^\n]*\n[^\n]*asks for your sudo password/);
  });
});
