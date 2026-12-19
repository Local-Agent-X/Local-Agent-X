import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstalledApps, spokenAppName } from "./installed-apps.js";

describe("spokenAppName", () => {
  it("drops the bitness in brackets", () => {
    expect(spokenAppName("Python 3.12 (64-bit)")).toBe("Python 3.12");
    expect(spokenAppName("Windows PowerShell (x86)")).toBe("Windows PowerShell");
  });

  it("is null for what is not an app a person opens by name", () => {
    for (const n of ["Uninstall WinZip", "Python 3.12 Module Docs (64-bit)", "VLC media player - reset preferences and cache files",
      "x64 Native Tools Command Prompt for VS 2022", "Release Notes", "https://example.com", "dfrgui", "services", ""]) {
      expect(spokenAppName(n)).toBeNull();
    }
  });
});

describe("readInstalledApps on Windows", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "lax-apps-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  const touch = (...parts: string[]) => {
    mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(root, ...parts), "");
  };

  it("lists the desktop's shortcuts first, then the Store apps, then the Start menu's, without repeats or junk", async () => {
    touch("home", "Desktop", "Ubisoft Connect.lnk");
    touch("home", "Desktop", "notes.txt");
    touch("public", "Desktop", "Discord.lnk");
    touch("programdata", "Microsoft", "Windows", "Start Menu", "Programs", "qBittorrent", "qBittorrent.lnk");
    touch("programdata", "Microsoft", "Windows", "Start Menu", "Programs", "qBittorrent", "Uninstall qBittorrent.lnk");
    touch("programdata", "Microsoft", "Windows", "Start Menu", "Programs", "Administrative Tools", "iSCSI Initiator.lnk");
    touch("appdata", "Microsoft", "Windows", "Start Menu", "Programs", "Discord Inc", "Discord.lnk");
    const env = { USERPROFILE: join(root, "home"), PUBLIC: join(root, "public"), ProgramData: join(root, "programdata"), APPDATA: join(root, "appdata") };
    const store = async () => ["Claude", "Calculator", "discord"];
    expect(await readInstalledApps("win32", env, store)).toEqual(["Ubisoft Connect", "Discord", "Claude", "Calculator", "qBittorrent"]);
  });

  it("is empty where none of the folders exist", async () => {
    expect(await readInstalledApps("win32", { USERPROFILE: join(root, "nobody") }, async () => [])).toEqual([]);
  });
});

describe("readInstalledApps elsewhere", () => {
  it("is empty on an OS it has no folders for", async () => {
    expect(await readInstalledApps("aix")).toEqual([]);
  });
});
