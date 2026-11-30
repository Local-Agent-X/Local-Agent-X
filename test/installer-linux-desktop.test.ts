import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DESKTOP_FEED_ROOT } from "../scripts/installer/desktop-package.mjs";
import { runDesktopStep } from "../scripts/installer/desktop-step.mjs";
import {
  desktopExecArgument, installedLinuxDesktopVersion, installLinuxDesktop, linuxDesktopEntry, linuxDesktopPaths,
} from "../scripts/installer/linux-desktop.mjs";
import { linuxInstallLayout, writeLinuxInstalledVersion } from "../scripts/installer/linux-install.mjs";
import { createReporter } from "../scripts/installer/reporter.mjs";
import { verifyInstallStep } from "../scripts/installer/step-verification.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tempRoot = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
};

const VERSION = "0.6.0";
const ARTIFACT = `Local-Agent-X-Desktop-${VERSION}-linux-x64.AppImage`;

function linuxFeed(bytes: Buffer, served: Buffer = bytes, { version = VERSION, status = 200 } = {}) {
  const artifact = `Local-Agent-X-Desktop-${version}-linux-x64.AppImage`;
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const metadata = `version: ${version}\nfiles:\n  - url: ${artifact}\n    sha512: ${sha512}\n    size: ${bytes.length}\npath: ${artifact}\n`;
  const calls: string[] = [];
  const fetchImpl = async (url: string) => {
    calls.push(url);
    if (status !== 200) return new Response("Not Found", { status });
    return new Response(url.endsWith(".yml") ? metadata : served);
  };
  return { calls, fetchImpl };
}

function harness({ bytes = Buffer.from("appimage-bytes"), served, env = {}, arch = "x64", version, status }: {
  bytes?: Buffer; served?: Buffer; env?: Record<string, string>; arch?: string; version?: string; status?: number;
} = {}) {
  const home = tempRoot("lax-linux-home-");
  const sourceRoot = tempRoot("lax-linux-src-");
  mkdirSync(join(sourceRoot, "public"), { recursive: true });
  writeFileSync(join(sourceRoot, "public", "icon.png"), "png-bytes");
  const feed = linuxFeed(bytes, served, { version, status });
  const lines: string[] = [];
  const spawned: Array<[string, string[]]> = [];
  const reporter = {
    log: (m: string) => lines.push(`log ${m}`),
    ok: (m: string) => lines.push(`ok ${m}`),
    warn: (m: string) => lines.push(`warn ${m}`),
    degrade: (m: string) => lines.push(`degrade ${m}`),
    fail: (m: string) => { throw new Error(m); },
    step: () => true,
    stepDone: () => {},
    resumedStepResult: () => undefined,
  };
  const processes = {
    spawnSync: (cmd: string, args: string[]) => { spawned.push([cmd, args]); return { status: 0 }; },
  };
  const context = {
    reporter, processes, env, arch, platform: "linux", homeDirectory: home, installRoot: sourceRoot,
    temporaryRoot: tempRoot("lax-linux-tmp-"), fetchImpl: feed.fetchImpl, retryDelayMs: 0,
  };
  return { home, sourceRoot, feed, lines, spawned, context, paths: linuxDesktopPaths(home) };
}

/** An AppImage the installer placed earlier, with the version it recorded. */
function preinstall(paths: ReturnType<typeof linuxDesktopPaths>, version: string) {
  mkdirSync(paths.appDirectory, { recursive: true });
  writeFileSync(paths.appImage, "installed-bytes", { mode: 0o755 });
  writeFileSync(paths.installedVersion, `${version}\n`);
}

describe("Linux desktop feed", () => {
  it("reads latest-linux.yml and installs the x64 AppImage it names", async () => {
    const h = harness();
    const result = await installLinuxDesktop(h.context);
    expect(h.feed.calls).toEqual([`${DESKTOP_FEED_ROOT}/latest-linux.yml`, `${DESKTOP_FEED_ROOT}/${ARTIFACT}`]);
    expect(result).toEqual({ appInstalled: true, appBuildPath: h.paths.appImage });
    expect(readFileSync(h.paths.appImage, "utf-8")).toBe("appimage-bytes");
  });

  it("refuses an AppImage whose SHA-512 differs from the feed, and places nothing", async () => {
    const h = harness({ served: Buffer.from("tampered") });
    await expect(installLinuxDesktop(h.context)).rejects.toThrow(/SHA-512 verification failed/);
    expect(existsSync(h.paths.appImage)).toBe(false);
    expect(existsSync(h.paths.desktopEntry)).toBe(false);
  });

  it("records the version it placed", async () => {
    const h = harness();
    await installLinuxDesktop(h.context);
    expect(readFileSync(h.paths.installedVersion, "utf-8")).toBe(`${VERSION}\n`);
    expect(installedLinuxDesktopVersion(h.paths)).toBe(VERSION);
  });
});

// Until a desktop-stable release carries latest-linux.yml, the feed answers
// 404. That leaves the install headless, as it was before Linux had an app;
// it must not fail the install and roll it back.
describe("a Linux feed with nothing to take", () => {
  it("installs headless when no AppImage is published, recorded as a degraded component", async () => {
    const h = harness({ status: 404 });
    expect(await installLinuxDesktop(h.context)).toEqual({ appInstalled: false, appBuildPath: null });
    expect(h.lines).toContainEqual(expect.stringMatching(/^degrade Desktop app not installed: Desktop package request failed \(404\) for .*latest-linux\.yml$/));
    expect(existsSync(h.paths.appDirectory)).toBe(false);
    expect(existsSync(h.paths.desktopEntry)).toBe(false);
  });

  it("keeps an installed app when the feed is gone, and still rewrites its launcher and menu entry", async () => {
    const h = harness({ status: 404 });
    preinstall(h.paths, "0.5.16");
    expect(await installLinuxDesktop(h.context)).toEqual({ appInstalled: true, appBuildPath: h.paths.appImage });
    expect(readFileSync(h.paths.appImage, "utf-8")).toBe("installed-bytes");
    expect(existsSync(h.paths.desktopEntry)).toBe(true);
    expect(existsSync(h.paths.launcher)).toBe(true);
    expect(h.lines).toContainEqual(expect.stringMatching(/^warn .*\(404\).* Keeping the installed Local Agent X 0\.5\.16\.$/));
  });

  it("refuses a feed that goes backwards: the installed AppImage stays and nothing is downloaded", async () => {
    const h = harness({ version: "0.5.1" });
    preinstall(h.paths, "0.5.16");
    expect(await installLinuxDesktop(h.context)).toEqual({ appInstalled: true, appBuildPath: h.paths.appImage });
    expect(h.feed.calls).toEqual([`${DESKTOP_FEED_ROOT}/latest-linux.yml`]);
    expect(readFileSync(h.paths.appImage, "utf-8")).toBe("installed-bytes");
    expect(readFileSync(h.paths.installedVersion, "utf-8")).toBe("0.5.16\n");
    expect(h.lines).toContainEqual("warn The desktop feed offers 0.5.1, older than the installed 0.5.16. Keeping the installed Local Agent X 0.5.16.");
  });

  it("counts the version the app updated itself to, not only the one the installer placed", async () => {
    // The installer placed 0.6.0; the app updated itself to 0.6.3 and, on its
    // first start as the installed AppImage, recorded that
    // (desktop/src/linux-installed-version.ts, through the same writer). A
    // feed rolled back to 0.6.1 is then older than what is installed.
    const h = harness({ version: "0.6.1" });
    preinstall(h.paths, "0.6.0");
    writeLinuxInstalledVersion(h.paths.installedVersion, "0.6.3");
    expect(installedLinuxDesktopVersion(h.paths)).toBe("0.6.3");
    expect(await installLinuxDesktop(h.context)).toEqual({ appInstalled: true, appBuildPath: h.paths.appImage });
    expect(h.feed.calls).toEqual([`${DESKTOP_FEED_ROOT}/latest-linux.yml`]);
    expect(readFileSync(h.paths.appImage, "utf-8")).toBe("installed-bytes");
    expect(h.lines).toContainEqual("warn The desktop feed offers 0.6.1, older than the installed 0.6.3. Keeping the installed Local Agent X 0.6.3.");
  });

  it("puts the AppImage and its version file where the app looks for them", () => {
    const home = "/home/ada";
    expect(linuxDesktopPaths(home)).toMatchObject(linuxInstallLayout(home));
  });

  it("takes a newer feed over an installed app", async () => {
    const h = harness();
    preinstall(h.paths, "0.5.16");
    await installLinuxDesktop(h.context);
    expect(readFileSync(h.paths.appImage, "utf-8")).toBe("appimage-bytes");
    expect(readFileSync(h.paths.installedVersion, "utf-8")).toBe(`${VERSION}\n`);
  });

  it("through the real reporter: the step completes, nothing exits, and the summary lists the desktop app", async () => {
    const h = harness({ status: 404 });
    const exits: number[] = [];
    const printed: string[] = [];
    const consoleImpl = { log: (m: string) => printed.push(m), warn: (m: string) => printed.push(m), error: (m: string) => printed.push(m) };
    const reporter = createReporter({ consoleImpl, exit: (code: number) => { exits.push(code); } });
    expect(await runDesktopStep({ ...h.context, reporter })).toEqual({ appInstalled: false, appBuildPath: null });
    expect(exits).toEqual([]);
    expect(reporter.degraded).toEqual([{ step: "desktop", message: expect.stringContaining("(404)") }]);
    expect(printed.some((line) => line.startsWith("[warn] Desktop app not installed:") && line.includes("continuing without it"))).toBe(true);
  });
});

describe("Linux desktop install", () => {
  it("writes the AppImage, the menu entry and the icon under ~/.local/share, and refreshes the menu cache", async () => {
    const h = harness();
    await installLinuxDesktop(h.context);
    const share = join(h.home, ".local", "share");
    expect(relative(share, h.paths.appImage)).toBe(join("local-agent-x", "Local-Agent-X.AppImage"));
    expect(relative(share, h.paths.desktopEntry)).toBe(join("applications", "local-agent-x.desktop"));
    expect(relative(share, h.paths.icon)).toBe(join("icons", "local-agent-x.png"));
    expect(readFileSync(h.paths.icon, "utf-8")).toBe("png-bytes");
    const entry = readFileSync(h.paths.desktopEntry, "utf-8");
    expect(entry).toContain(`Exec=${desktopExecArgument(h.paths.launcher)}\n`);
    expect(readFileSync(h.paths.launcher, "utf-8")).toMatch(/^#!\/bin\/sh\n/);
    expect(entry).toContain(`Icon=${h.paths.icon.replace(/\\/g, "\\\\")}\n`);
    expect(entry).not.toContain("--no-sandbox");
    // The class Electron gives the window, as the AppImage's own entry names it.
    expect(entry).toContain("StartupWMClass=Local Agent X\n");
    expect(h.spawned).toContainEqual(["update-desktop-database", [h.paths.applicationsDirectory]]);
  });

  it("is idempotent: a second run replaces the files and leaves no partial copy", async () => {
    const h = harness();
    await installLinuxDesktop(h.context);
    const firstEntry = readFileSync(h.paths.desktopEntry, "utf-8");
    await installLinuxDesktop(h.context);
    expect(readFileSync(h.paths.desktopEntry, "utf-8")).toBe(firstEntry);
    expect(readdirSync(h.paths.appDirectory).filter((name) => name.endsWith(".partial"))).toEqual([]);
    expect(readFileSync(h.paths.appImage, "utf-8")).toBe("appimage-bytes");
  });

  it("skips with LAX_SKIP_APP, and on arm64 where no AppImage is built, without a download", async () => {
    for (const options of [{ env: { LAX_SKIP_APP: "1" } }, { arch: "arm64" }]) {
      const h = harness(options);
      expect(await installLinuxDesktop(h.context)).toEqual({ appInstalled: false, appBuildPath: null });
      expect(h.feed.calls).toEqual([]);
      expect(existsSync(h.paths.appDirectory)).toBe(false);
    }
  });

  it("says how to install libfuse 2 when this system lacks it, and is quiet when ldconfig lists it", async () => {
    const missing = harness();
    await installLinuxDesktop({ ...missing.context, osRelease: 'ID=ubuntu\nVERSION_ID="24.04"\n' });
    expect(missing.lines).toContainEqual(expect.stringMatching(/^warn This system has no libfuse 2 .* To install it: sudo apt install libfuse2t64$/));
    const present = harness();
    present.context.processes.spawnSync = (cmd: string, args: string[]) => {
      present.spawned.push([cmd, args]);
      return { status: 0, stdout: cmd === "ldconfig" ? "\tlibfuse.so.2 (libc6,x86-64) => /lib/x86_64-linux-gnu/libfuse.so.2\n" : "" };
    };
    await installLinuxDesktop(present.context);
    expect(present.lines.some((line) => line.includes("libfuse"))).toBe(false);
  });

  it("is what the desktop step runs on Linux", async () => {
    const h = harness();
    expect(await runDesktopStep(h.context)).toEqual({ appInstalled: true, appBuildPath: h.paths.appImage });
  });
});

// The Desktop Entry spec's reading of an Exec value, for one quoted argument:
// string unescaping first, then the quoting rules, then %% -> %.
function readExecArgument(value: string): string {
  const unescaped = value.replace(/\\(.)/g, (_, c: string) => (c === "\\" ? "\\" : `\\${c}`));
  expect(unescaped.startsWith('"') && unescaped.endsWith('"')).toBe(true);
  return unescaped.slice(1, -1).replace(/\\([\\"`$])/g, "$1").replace(/%%/g, "%");
}

describe("Exec quoting", () => {
  it.each([
    "/home/ada/.local/share/local-agent-x/Local-Agent-X.AppImage",
    "/home/a b/.local/share/local-agent-x/Local-Agent-X.AppImage",
    "/home/$(rm -rf ~)/`x`/\"q\"/back\\slash/100%/;|&<>*?#'",
  ])("keeps %s one literal argument", (path) => {
    const value = desktopExecArgument(path);
    expect(readExecArgument(value)).toBe(path);
    expect(value).toMatch(/^".*"$/);
  });

  it("refuses a path with a control character rather than writing a broken entry", () => {
    expect(() => desktopExecArgument("/home/a\nb/app")).toThrow(/control character/);
    expect(() => linuxDesktopEntry({ exec: "/ok", icon: "/bad\ticon" })).toThrow(/control character/);
  });
});

describe("Linux desktop step verification", () => {
  const verify = (home: string, env: Record<string, string> = {}, arch = "x64") =>
    verifyInstallStep("desktop", { platform: "linux", env, arch, homeDirectory: home, processes: {} });

  it("is absent until the AppImage exists, then present", () => {
    const home = tempRoot("lax-linux-verify-");
    expect(verify(home)).toBe("absent");
    const { appImage } = linuxDesktopPaths(home);
    mkdirSync(join(appImage, ".."), { recursive: true });
    writeFileSync(appImage, "x", { mode: 0o755 });
    expect(verify(home)).toBe("present");
  });

  it("is present when the app was skipped or no AppImage exists for the architecture", () => {
    const home = tempRoot("lax-linux-verify-");
    expect(verify(home, { LAX_SKIP_APP: "1" })).toBe("present");
    expect(verify(home, {}, "arm64")).toBe("present");
  });
});

describe("Linux uninstall", () => {
  it("removes every path the desktop install writes", () => {
    const script = readFileSync(join(process.cwd(), "scripts/uninstall/lax-uninstall.sh"), "utf-8");
    const home = "/HOME";
    const { appDirectory, desktopEntry, icon } = linuxDesktopPaths(home);
    for (const path of [appDirectory, desktopEntry, icon]) {
      const rel = relative(home, path).split("\\").join("/");
      expect(script).toContain(`"$HOME/${rel}"`);
    }
    expect(script).toContain("update-desktop-database");
  });
});
