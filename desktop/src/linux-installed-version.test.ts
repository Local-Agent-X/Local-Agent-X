import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { linuxInstallLayout, readLinuxInstalledVersion } from "./contract/linux-install";
import { recordLinuxInstalledVersion } from "./linux-installed-version";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A home where the installer placed an AppImage and recorded `recorded`. */
function installedHome(recorded: string | null) {
  const home = mkdtempSync(join(tmpdir(), "lax-linux-version-"));
  homes.push(home);
  const layout = linuxInstallLayout(home);
  mkdirSync(layout.appDirectory, { recursive: true });
  writeFileSync(layout.appImage, "appimage");
  if (recorded) writeFileSync(layout.installedVersion, `${recorded}\n`);
  return { home, layout };
}

describe("the installed AppImage records its own version for the installer", () => {
  it("after an in-app update, the installer's floor is the version on disk, not the one it placed", () => {
    const { home, layout } = installedHome("0.6.0");
    expect(recordLinuxInstalledVersion({ platform: "linux", packaged: true, appImage: layout.appImage, version: "0.6.3", home })).toBe(true);
    expect(readFileSync(layout.installedVersion, "utf-8")).toBe("0.6.3\n");
    expect(readLinuxInstalledVersion(layout.installedVersion)).toBe("0.6.3");
  });

  it("leaves the file alone when it already names this version, and writes one that is missing", () => {
    const current = installedHome("0.6.3");
    const write = vi.fn();
    expect(recordLinuxInstalledVersion({ platform: "linux", packaged: true, appImage: current.layout.appImage, version: "0.6.3", home: current.home, log: { warn: write } })).toBe(true);
    expect(write).not.toHaveBeenCalled();

    const missing = installedHome(null);
    expect(recordLinuxInstalledVersion({ platform: "linux", packaged: true, appImage: missing.layout.appImage, version: "0.6.3", home: missing.home })).toBe(true);
    expect(readFileSync(missing.layout.installedVersion, "utf-8")).toBe("0.6.3\n");
  });

  it("writes nothing for any other start: another AppImage, a source build, another platform, no installed AppImage", () => {
    const { home, layout } = installedHome("0.6.0");
    const elsewhere = join(home, "Downloads", "Local-Agent-X-Desktop-0.6.3-linux-x64.AppImage");
    mkdirSync(join(home, "Downloads"));
    writeFileSync(elsewhere, "appimage");
    const log = { warn: vi.fn() };
    for (const facts of [
      { platform: "linux" as NodeJS.Platform, packaged: true, appImage: elsewhere },
      { platform: "linux" as NodeJS.Platform, packaged: false, appImage: layout.appImage },
      { platform: "linux" as NodeJS.Platform, packaged: true, appImage: undefined },
      { platform: "win32" as NodeJS.Platform, packaged: true, appImage: layout.appImage },
    ]) {
      expect(recordLinuxInstalledVersion({ ...facts, version: "0.6.3", home, log })).toBe(false);
    }
    expect(readFileSync(layout.installedVersion, "utf-8")).toBe("0.6.0\n");

    const empty = mkdtempSync(join(tmpdir(), "lax-linux-version-"));
    homes.push(empty);
    expect(recordLinuxInstalledVersion({ platform: "linux", packaged: true, appImage: elsewhere, version: "0.6.3", home: empty, log })).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("compares the AppImage by its real path, as the installer's symlinked home resolves", () => {
    const { home, layout } = installedHome("0.6.0");
    const realpath = (path: string) => path.replace(`${home}/via-link`, home);
    const linked = layout.appImage.replace(home, `${home}/via-link`);
    expect(recordLinuxInstalledVersion({ platform: "linux", packaged: true, appImage: linked, version: "0.6.3", home, realpath })).toBe(true);
    expect(readLinuxInstalledVersion(layout.installedVersion)).toBe("0.6.3");
  });
});
