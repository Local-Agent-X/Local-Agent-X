import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DESKTOP_FEED_ROOT } from "../scripts/installer/desktop-package.mjs";
import { installLinuxDesktop, linuxDesktopPaths } from "../scripts/installer/linux-desktop.mjs";
import { localFeed } from "../scripts/linux-desktop-smoke/install-app.mjs";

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
});
