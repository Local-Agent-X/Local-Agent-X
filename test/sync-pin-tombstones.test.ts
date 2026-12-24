/**
 * Pin tombstones — verify the write/clear/apply contract that stops
 * sync-pull from re-adding pins the user explicitly removed.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, realpathSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  pinTombstonePaths,
  tombstonePin,
  clearPinTombstone,
  listTombstonedPinNames,
  applyPinTombstones,
} from "../src/sync/pin-tombstones.js";
import { pullSidebarPins } from "../src/sync/pull-files/pull-pins.js";
import { saveSettings, settingsPath } from "../src/settings.js";

let dataDir: string;
let syncRepoDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "pintomb-data-"));
  syncRepoDir = mkdtempSync(join(tmpdir(), "pintomb-sync-"));
});

afterEach(() => {
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  try { rmSync(syncRepoDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe("tombstonePin", () => {
  it("writes to BOTH local and synced stores", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    tombstonePin(paths, "Pixel To Do");
    expect(existsSync(paths.localFile)).toBe(true);
    const local = JSON.parse(readFileSync(paths.localFile, "utf-8"));
    expect(local).toHaveLength(1);
    expect(local[0].name).toBe("Pixel To Do");
    expect(existsSync(join(paths.syncDir, "Pixel_To_Do.json"))).toBe(true);
  });

  it("is idempotent — second call doesn't duplicate", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    tombstonePin(paths, "X");
    tombstonePin(paths, "X");
    const local = JSON.parse(readFileSync(paths.localFile, "utf-8"));
    expect(local).toHaveLength(1);
  });

  it("each unpin writes its own synced tombstone file", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    tombstonePin(paths, "A");
    tombstonePin(paths, "B");
    expect(existsSync(join(paths.syncDir, "A.json"))).toBe(true);
    expect(existsSync(join(paths.syncDir, "B.json"))).toBe(true);
  });
});

describe("clearPinTombstone (resurrection)", () => {
  it("removes from local AND synced stores", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    tombstonePin(paths, "X");
    expect(existsSync(join(paths.syncDir, "X.json"))).toBe(true);

    clearPinTombstone(paths, "X");
    const local = JSON.parse(readFileSync(paths.localFile, "utf-8"));
    expect(local).toHaveLength(0);
    expect(existsSync(join(paths.syncDir, "X.json"))).toBe(false);
  });

  it("clearing a non-existent tombstone is a no-op (doesn't throw)", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    expect(() => clearPinTombstone(paths, "NeverTombstoned")).not.toThrow();
  });
});

describe("listTombstonedPinNames", () => {
  it("returns empty set when no tombstones exist", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    expect(listTombstonedPinNames(paths).size).toBe(0);
  });

  it("returns the union of local + synced names", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    tombstonePin(paths, "A");
    tombstonePin(paths, "B");
    const names = listTombstonedPinNames(paths);
    expect(names.has("A")).toBe(true);
    expect(names.has("B")).toBe(true);
    expect(names.size).toBe(2);
  });
});

describe("applyPinTombstones (the filter)", () => {
  it("drops pins whose name is in the tombstone set", () => {
    const remote = [
      { name: "Pixel To Do", icon: "🕹️", url: "/apps/pixel/" },
      { name: "Dino", icon: "🦖", url: "/apps/dino/" },
      { name: "Funding Scanner", icon: "💰", url: "/apps/funding/" },
    ];
    const filtered = applyPinTombstones(remote, new Set(["Pixel To Do", "Dino"]));
    expect(filtered).toHaveLength(1);
    expect(filtered[0].name).toBe("Funding Scanner");
  });

  it("returns the input array unchanged when tombstone set is empty", () => {
    const remote = [{ name: "A", url: "/apps/a/" }];
    expect(applyPinTombstones(remote, new Set())).toEqual(remote);
  });
});

describe("end-to-end roaming scenario", () => {
  it("user unpins on this machine → next pull from remote (still has pin) drops it", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    // Step 1: user unpins "Pixel" here.
    tombstonePin(paths, "Pixel");
    // Step 2: remote pull-files reads the remote's sidebar-pins.json (other
    // machine still has Pixel pinned) and filters through local tombstones.
    const remotePins = [{ name: "Pixel", icon: "🕹️", url: "/apps/pixel/" }];
    const tombstoned = listTombstonedPinNames(paths);
    const result = applyPinTombstones(remotePins, tombstoned);
    expect(result).toHaveLength(0); // Pixel stays unpinned, even though remote has it.
  });

  it("user re-pins after tombstoning → filter no longer drops it", () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    tombstonePin(paths, "Pixel");
    // User changes their mind — re-pin.
    clearPinTombstone(paths, "Pixel");

    const remotePins = [{ name: "Pixel", icon: "🕹️", url: "/apps/pixel/" }];
    const tombstoned = listTombstonedPinNames(paths);
    const result = applyPinTombstones(remotePins, tombstoned);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("Pixel");
  });
});

// The pull itself: it merges the synced pins into this computer's settings.json
// and saves it, so what is asserted is the file the sidebar is drawn from.
describe("pullSidebarPins", () => {
  const pin = (name: string) => ({ name, icon: "📌", url: `/apps/${name.toLowerCase()}/` });
  const [A, B, C] = [pin("A"), pin("B"), pin("C")];
  const OTHER_SETTINGS = { theme: "light", port: 8765, voice: { rate: 1.5 } };

  /** The pull saves to the settings file of the home folder, not to dataDir:
   *  nothing is saved unless that file is in the temp folder. */
  function saveLocalPins(pins: Array<ReturnType<typeof pin>>): void {
    const fromTemp = relative(realpathSync.native(tmpdir()), realpathSync.native(dirname(settingsPath())));
    expect(fromTemp !== "" && !fromTemp.startsWith("..") && !isAbsolute(fromTemp), `${settingsPath()} is under the temp folder`).toBe(true);
    saveSettings({ ...OTHER_SETTINGS, sidebarPins: pins });
  }

  const syncedPins = (pins: Array<ReturnType<typeof pin>>): void =>
    writeFileSync(join(syncRepoDir, "sidebar-pins.json"), JSON.stringify(pins));

  function savedSettings(): { pins: Array<ReturnType<typeof pin>>; rest: Record<string, unknown> } {
    const { sidebarPins, ...rest } = JSON.parse(readFileSync(settingsPath(), "utf-8"));
    return { pins: [...sidebarPins].sort((x, y) => x.name.localeCompare(y.name)), rest };
  }

  it("a pin removed on another computer is gone here after the pull, and the other settings are kept", async () => {
    saveLocalPins([A, B]);
    syncedPins([A, B, C]);
    const otherDataDir = mkdtempSync(join(tmpdir(), "pintomb-other-"));
    try {
      tombstonePin(pinTombstonePaths(otherDataDir, syncRepoDir), "B");
      await pullSidebarPins(dataDir, syncRepoDir);
    } finally {
      rmSync(otherDataDir, { recursive: true, force: true });
    }
    expect(savedSettings()).toEqual({ pins: [A, C], rest: OTHER_SETTINGS });
  });

  it("with no tombstones, the pull keeps this computer's pins and adds the synced ones", async () => {
    saveLocalPins([A, B]);
    syncedPins([A, C]);
    await pullSidebarPins(dataDir, syncRepoDir);
    expect(savedSettings()).toEqual({ pins: [A, B, C], rest: OTHER_SETTINGS });
  });

  it("a pin removed here stays removed at the next pull, until it is pinned again", async () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    syncedPins([A, B, C]);
    saveLocalPins([A]);
    tombstonePin(paths, "B");
    await pullSidebarPins(dataDir, syncRepoDir);
    expect(savedSettings().pins).toEqual([A, C]);

    saveLocalPins([A, B, C]);
    clearPinTombstone(paths, "B");
    await pullSidebarPins(dataDir, syncRepoDir);
    expect(savedSettings().pins).toEqual([A, B, C]);
  });

  it("a pin removed here stays removed on this computer's own record when the synced one is missing", async () => {
    const paths = pinTombstonePaths(dataDir, syncRepoDir);
    saveLocalPins([A]);
    tombstonePin(paths, "B");
    rmSync(join(paths.syncDir, "B.json"));
    syncedPins([A, B, C]);
    await pullSidebarPins(dataDir, syncRepoDir);
    expect(savedSettings().pins).toEqual([A, C]);
  });
});
