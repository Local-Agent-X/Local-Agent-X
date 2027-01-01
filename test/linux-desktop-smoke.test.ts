import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DESKTOP_FEED_ROOT } from "../scripts/installer/desktop-package.mjs";
import { installLinuxDesktop, linuxDesktopPaths } from "../scripts/installer/linux-desktop.mjs";
import { installedPathsFile, localFeed } from "../scripts/linux-desktop-smoke/install-app.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The AppArmor launch test (scripts/linux-desktop-smoke/smoke.sh installed)
// installs the built AppImage with the installer's real desktop step, fed from
// the two files the build produced instead of the published feed.
describe("the launch test installs the AppImage the way the installer does", () => {
  it("serves exactly the build's latest-linux.yml and AppImage, and the installer takes them", async () => {
    const root = mkdtempSync(join(tmpdir(), "lax-smoke-feed-"));
    roots.push(root);
    const version = "0.6.7";
    const name = `Local-Agent-X-Desktop-${version}-linux-x64.AppImage`;
    const bytes = Buffer.from("built-appimage");
    const appImage = join(root, name);
    const metadata = join(root, "latest-linux.yml");
    writeFileSync(appImage, bytes);
    writeFileSync(metadata, `version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${createHash("sha512").update(bytes).digest("base64")}\n    size: ${bytes.length}\npath: ${name}\n`);

    const fetchImpl = localFeed({ metadata, appImage });
    expect((await fetchImpl(`${DESKTOP_FEED_ROOT}/elsewhere.yml`)).status).toBe(404);
    expect(await (await fetchImpl(`${DESKTOP_FEED_ROOT}/latest-linux.yml`)).text()).toContain(`version: ${version}`);

    const home = join(root, "home");
    const lines: string[] = [];
    const reporter = {
      log: (m: string) => lines.push(m), ok: (m: string) => lines.push(m), warn: (m: string) => lines.push(m),
      degrade: (m: string) => { throw new Error(m); }, fail: (m: string) => { throw new Error(m); },
    };
    const result = await installLinuxDesktop({
      reporter, processes: { spawnSync: () => ({ status: 1 }) }, env: {}, arch: "x64", homeDirectory: home,
      installRoot: root, fetchImpl, retryDelayMs: 0, temporaryRoot: root,
    });
    const paths = linuxDesktopPaths(home);
    expect(result).toEqual({ appInstalled: true, appBuildPath: paths.appImage });
    expect(readFileSync(paths.appImage)).toEqual(bytes);
    expect(existsSync(paths.launcher)).toBe(true);
    // A Windows path has backslashes, which an AppArmor profile cannot attach to.
    if (process.platform !== "win32") expect(existsSync(paths.apparmorProfile)).toBe(true);
  });

  it("tells the test where the installer put the AppImage, the launcher and the launcher's log, from its own paths", () => {
    const paths = linuxDesktopPaths("/home/someone");
    const file = installedPathsFile(paths);
    // smoke.sh reads each with sed -n "s/^<name>=//p": one line per name.
    const read = (name: string) => file.split("\n").filter((line) => line.startsWith(`${name}=`)).map((line) => line.slice(name.length + 1));
    expect(read("appImage")).toEqual([paths.appImage]);
    expect(read("launcher")).toEqual([paths.launcher]);
    expect(read("launchLog")).toEqual([paths.launchLog]);
    expect(file.endsWith("\n")).toBe(true);
    expect(file.trimEnd().split("\n")).toHaveLength(3);
  });
});

// The app crashed once at start on a runner (run 53163025997). Its dump was
// outside the directory the workflow uploads, so nothing said where it crashed.
describe.runIf(process.platform === "linux")("a launch test that fails", () => {
  it("keeps the crash dump the app wrote, and not one from before the launch", () => {
    const root = mkdtempSync(join(tmpdir(), "lax-smoke-crash-"));
    roots.push(root);
    const [bin, config, work] = ["bin", "config", "work"].map((name) => join(root, name));
    for (const dir of [bin, config]) mkdirSync(dir);
    writeFileSync(join(config, "old.dmp"), "before");
    spawnSync("touch", ["-d", "1 hour ago", join(config, "old.dmp")]);
    // Stands in for the virtual display and the app: writes a dump and dies.
    writeFileSync(join(bin, "xvfb-run"), '#!/bin/sh\nmkdir -p "$XDG_CONFIG_HOME/app/Crashpad/pending"\necho crashed > "$XDG_CONFIG_HOME/app/Crashpad/pending/new.dmp"\nexit 1\n');
    chmodSync(join(bin, "xvfb-run"), 0o755);
    const appImage = join(root, "app.AppImage");
    writeFileSync(appImage, "");

    const run = spawnSync("bash", [resolve("scripts/linux-desktop-smoke/smoke.sh"), "appimage", appImage], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: config, LAX_SMOKE_DIR: work, LAX_SMOKE_READY_SECONDS: "5" },
    });
    expect(run.status, run.stdout + run.stderr).not.toBe(0);
    expect(readFileSync(join(work, "crash-dumps", "new.dmp"), "utf8")).toBe("crashed\n");
    expect(existsSync(join(work, "crash-dumps", "old.dmp"))).toBe(false);
  }, 60_000);
});
