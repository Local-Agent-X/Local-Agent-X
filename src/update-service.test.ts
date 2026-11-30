import { afterEach, describe, expect, it, vi } from "vitest";
import { bustUpdateCache, checkForUpdate, compareDottedVersions, stableInstallerUrl } from "./update-service.js";
import { LINUX_INSTALL_DOCS_URL, LINUX_REINSTALL_COMMAND } from "./desktop-contract/linux-install.js";

const electronEnv = "LAX_DESKTOP_ELECTRON_VERSION";
const chromiumEnv = "LAX_DESKTOP_CHROMIUM_VERSION";

afterEach(() => {
  delete process.env[electronEnv];
  delete process.env[chromiumEnv];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  bustUpdateCache();
});

describe("compareDottedVersions", () => {
  it("compares numeric components instead of lexicographic strings", () => {
    expect(compareDottedVersions("9.10.0", "10.2.0")).toBe(-1);
    expect(compareDottedVersions("43.2", "43.2.0")).toBe(0);
    expect(compareDottedVersions("44.0.0", "43.12.9")).toBe(1);
  });
});

describe("native runtime update check", () => {
  it("does not fetch or require a native update outside the desktop shell", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await checkForUpdate(true);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.nativeUpdateRequired).toBeUndefined();
    expect(result.installedElectronVersion).toBeUndefined();
  });

  it("reports an older installed Electron runtime separately from source updates", async () => {
    process.env[electronEnv] = "35.7.5";
    process.env[chromiumEnv] = "134.0.6998.205";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      schemaVersion: 1,
      electronVersion: "43.2.0",
      chromiumVersion: "150.0.0.0",
    }), { status: 200 })));

    const result = await checkForUpdate(true);

    expect(result.installedElectronVersion).toBe("35.7.5");
    expect(result.installedChromiumVersion).toBe("134.0.6998.205");
    expect(result.requiredElectronVersion).toBe("43.2.0");
    expect(result.requiredChromiumVersion).toBe("150.0.0.0");
    expect(result.nativeUpdateRequired).toBe(true);
    expect(result.nativeInstallerUrl).toBe(stableInstallerUrl(process.platform, process.arch));
    expect(typeof result.updateAvailable).toBe("boolean");
  });

  it("sends each platform's too-old desktop app to its download on the rolling release", () => {
    const rolling = "https://github.com/Local-Agent-X/Local-Agent-X/releases/download/rolling/";
    expect(stableInstallerUrl("win32", "x64")).toBe(`${rolling}Install.Local.Agent.X.Windows.Installer.exe`);
    expect(stableInstallerUrl("darwin", "arm64")).toBe(`${rolling}Install.Local.Agent.X.Mac.Installer.dmg`);
    // Linux has no installer program to download: the update is ./install.sh
    // run again, which docs/linux.md walks through and the desktop app's own
    // text names (both from src/desktop-contract/linux-install.ts). Never the
    // bare AppImage, which has no server to start without that install.
    expect(stableInstallerUrl("linux", "x64")).toBe(LINUX_INSTALL_DOCS_URL);
    expect(LINUX_INSTALL_DOCS_URL).toBe("https://github.com/Local-Agent-X/Local-Agent-X/blob/main/docs/linux.md#install");
    expect(LINUX_REINSTALL_COMMAND).toBe("./install.sh");
    // No arm64 AppImage is built yet, so there is nowhere to send it.
    expect(stableInstallerUrl("linux", "arm64")).toBeUndefined();
    expect(stableInstallerUrl("freebsd", "x64")).toBeUndefined();
  });

  it("keeps the source result when the runtime manifest is invalid", async () => {
    process.env[electronEnv] = "43.2.0";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      schemaVersion: 1,
      electronVersion: "not-a-version",
      chromiumVersion: "150.0.0.0",
    }), { status: 200 })));

    const result = await checkForUpdate(true);

    expect(typeof result.updateAvailable).toBe("boolean");
    expect(result.nativeUpdateRequired).toBeUndefined();
    expect(result.nativeRuntimeCheckError).toMatch(/invalid shape/);
    expect(result.error ?? "").not.toContain("runtime manifest");
  });
});
