import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, renameSync, utimesSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { tmpdir, hostname } from "node:os";
import {
  applyTombstones, tombstoneEagerly, writeTombstonesForDeletedApps, type TombstonePaths,
} from "../src/sync/tombstones.js";

// The real push and pull steps, on folders each test makes for itself.
// No git, file watchers or config: `tombstonePaths` is never called here,
// because it resolves the user's own workspace/apps.

interface Tombstone { name: string; deletedAt: string; deletedBy: string }

/** The layout `tombstonePaths` documents, under a machine folder and a sync repo the test made. */
function pathsFor(machineRoot: string, syncRoot: string): TombstonePaths {
  return {
    snapshotFile: join(machineRoot, "sync-state", "last-pushed-apps.json"),
    tombstonesDir: join(syncRoot, ".tombstones"),
    appsDir: join(machineRoot, "workspace", "apps"),
    syncItemsDir: join(syncRoot, "workspace", "apps"),
  };
}

/** These functions delete folders, so each path must be inside a folder this file made in the OS temp folder. */
function assertOwnTempPaths(paths: TombstonePaths): void {
  for (const path of [paths.appsDir, paths.snapshotFile, paths.tombstonesDir, paths.syncItemsDir]) {
    expect(path.startsWith(tmpdir() + sep), path).toBe(true);
    expect(relative(tmpdir(), path).split(sep)[0], path).toMatch(/^(sync-tombstone-test|tomb-(A|B|sync)\d?)-\w{6}$/);
  }
}

const entries = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

/** Each tombstone's name and content; the content holds the time it was written. */
function tombstonesIn(dir: string): Map<string, string> {
  return new Map(entries(dir).filter(file => file.endsWith(".json"))
    .map(file => [file.slice(0, -5), readFileSync(join(dir, file), "utf-8")]));
}

/** Runs `step` with the clock a second ahead. An app and its tombstone are made
 *  milliseconds apart here, closer than the disk's clock and Date.now() agree. */
function aSecondLater<T>(step: () => T): T {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1_000 });
  try { return step(); } finally { vi.useRealTimers(); }
}

/** Runs the real push step and reports what it changed on disk. */
function push(paths: TombstonePaths): { newTombstones: string[]; clearedTombstones: string[]; firstRun: boolean } {
  assertOwnTempPaths(paths);
  const hadSnapshot = existsSync(paths.snapshotFile);
  const before = tombstonesIn(paths.tombstonesDir);
  aSecondLater(() => writeTombstonesForDeletedApps(paths));
  const after = tombstonesIn(paths.tombstonesDir);
  return {
    newTombstones: [...after.keys()].filter(name => after.get(name) !== before.get(name)),
    clearedTombstones: [...before.keys()].filter(name => !after.has(name)),
    firstRun: !hadSnapshot && existsSync(paths.snapshotFile),
  };
}

/** Runs the real pull step and returns the apps it removed from disk. */
async function pull(paths: TombstonePaths): Promise<string[]> {
  assertOwnTempPaths(paths);
  const before = entries(paths.appsDir);
  await applyTombstones(paths, async (path) => rmSync(path, { recursive: true }));
  const after = new Set(entries(paths.appsDir));
  return before.filter(name => !after.has(name));
}

let tmpRoot: string;
let paths: TombstonePaths;
let appsDir: string;
let snapshotFile: string;
let tombstonesDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "sync-tombstone-test-"));
  paths = pathsFor(tmpRoot, join(tmpRoot, "sync-repo"));
  assertOwnTempPaths(paths);
  ({ appsDir, snapshotFile, tombstonesDir } = paths);
  mkdirSync(appsDir, { recursive: true });
});

afterEach(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

function makeApp(name: string): void {
  mkdirSync(join(appsDir, name), { recursive: true });
  writeFileSync(join(appsDir, name, "index.html"), `<!-- ${name} -->`);
}

/** The app made again under its name, dated after a tombstone aSecondLater wrote. */
function rebuildApp(name: string): void {
  makeApp(name);
  const later = new Date(Date.now() + 5_000);
  utimesSync(join(appsDir, name, "index.html"), later, later);
}

function removeApp(name: string): void {
  rmSync(join(appsDir, name), { recursive: true, force: true });
}

describe("tombstone push — first run", () => {
  it("first push initializes snapshot and writes ZERO tombstones (no retroactive deletes)", () => {
    makeApp("alpha"); makeApp("beta"); makeApp("gamma");
    const r = push(paths);
    expect(r.firstRun).toBe(true);
    expect(r.newTombstones).toHaveLength(0);
    // Snapshot should contain all 3 apps
    const snap = JSON.parse(readFileSync(snapshotFile, "utf-8"));
    expect(snap).toEqual(["alpha", "beta", "gamma"]);
    // No tombstones written
    expect(existsSync(tombstonesDir)).toBe(false);
  });
});

describe("tombstone push — detect deletions since last push", () => {
  it("writes a tombstone for an app present last push but missing now", () => {
    makeApp("alpha"); makeApp("beta");
    push(paths); // baseline
    removeApp("beta");
    const r = push(paths);
    expect(r.firstRun).toBe(false);
    expect(r.newTombstones).toEqual(["beta"]);
    expect(existsSync(join(tombstonesDir, "beta.json"))).toBe(true);
    // Snapshot now reflects the deletion
    const snap = JSON.parse(readFileSync(snapshotFile, "utf-8"));
    expect(snap).toEqual(["alpha"]);
  });

  it("tombstone payload includes name + timestamp + machine identity", () => {
    makeApp("alpha");
    push(paths);
    removeApp("alpha");
    push(paths);
    const t: Tombstone = JSON.parse(readFileSync(join(tombstonesDir, "alpha.json"), "utf-8"));
    expect(t.name).toBe("alpha");
    expect(t.deletedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(t.deletedBy).toBe(hostname());
  });

  it("does NOT re-write the same tombstone if the app stays deleted across pushes", () => {
    makeApp("alpha"); makeApp("beta");
    push(paths);
    removeApp("beta");
    push(paths);
    const stat1 = require("node:fs").statSync(join(tombstonesDir, "beta.json"));
    // Second push with no new deletes — snapshot already excludes beta,
    // so the diff is empty and no re-write happens
    const r2 = push(paths);
    expect(r2.newTombstones).toHaveLength(0);
    const stat2 = require("node:fs").statSync(join(tombstonesDir, "beta.json"));
    expect(stat2.mtimeMs).toBe(stat1.mtimeMs);
  });

  it("does NOT tombstone apps that were never in the snapshot (machine-only apps)", () => {
    // The bug fix. Snapshot has [alpha, beta]; current has [alpha] (beta
    // deleted) AND a brand-new gamma that was never in any prior snapshot.
    // Write happens for beta. gamma is just added and snapshot updates.
    // The original bug: gamma would have been deleted by the OTHER machine
    // because IT didn't have gamma. With tombstones, gamma never gets a
    // tombstone, so the other machine leaves its own gamma alone.
    makeApp("alpha"); makeApp("beta");
    push(paths);
    removeApp("beta");
    makeApp("gamma");
    const r = push(paths);
    expect(r.newTombstones).toEqual(["beta"]);
    expect(existsSync(join(tombstonesDir, "gamma.json"))).toBe(false);
    expect(existsSync(join(tombstonesDir, "alpha.json"))).toBe(false);
  });
});

describe("tombstone pull — apply remote tombstones to local", () => {
  it("removes a local app when a tombstone for it exists", async () => {
    makeApp("alpha"); makeApp("beta");
    mkdirSync(tombstonesDir, { recursive: true });
    writeFileSync(join(tombstonesDir, "beta.json"), JSON.stringify({
      name: "beta", deletedAt: new Date(Date.now() + 1_000).toISOString(), deletedBy: "other-machine",
    }));
    const removed = await pull(paths);
    expect(removed).toEqual(["beta"]);
    expect(existsSync(join(appsDir, "beta"))).toBe(false);
    expect(existsSync(join(appsDir, "alpha"))).toBe(true);
  });

  it("is a no-op when the tombstoned app doesn't exist locally", async () => {
    makeApp("alpha");
    mkdirSync(tombstonesDir, { recursive: true });
    writeFileSync(join(tombstonesDir, "ghost.json"), JSON.stringify({
      name: "ghost", deletedAt: new Date(Date.now() + 1_000).toISOString(), deletedBy: "other-machine",
    }));
    const removed = await pull(paths);
    expect(removed).toHaveLength(0);
    expect(existsSync(join(appsDir, "alpha"))).toBe(true);
  });

  it("does NOT touch local apps that have no tombstone", async () => {
    makeApp("alpha"); makeApp("beta"); makeApp("gamma");
    mkdirSync(tombstonesDir, { recursive: true });
    writeFileSync(join(tombstonesDir, "alpha.json"), JSON.stringify({
      name: "alpha", deletedAt: new Date(Date.now() + 1_000).toISOString(), deletedBy: "other-machine",
    }));
    await pull(paths);
    // Only alpha was tombstoned — beta and gamma must survive
    expect(existsSync(join(appsDir, "alpha"))).toBe(false);
    expect(existsSync(join(appsDir, "beta"))).toBe(true);
    expect(existsSync(join(appsDir, "gamma"))).toBe(true);
  });

  it("is a safe no-op when tombstones dir doesn't exist", async () => {
    makeApp("alpha");
    expect(await pull(paths)).toEqual([]);
    expect(existsSync(join(appsDir, "alpha"))).toBe(true);
  });

  it("ignores non-.json entries in tombstones dir", async () => {
    makeApp("alpha");
    mkdirSync(tombstonesDir, { recursive: true });
    writeFileSync(join(tombstonesDir, "README"), "not a tombstone");
    writeFileSync(join(tombstonesDir, "alpha.txt"), "wrong extension");
    const removed = await pull(paths);
    expect(removed).toHaveLength(0);
    expect(existsSync(join(appsDir, "alpha"))).toBe(true);
  });
});

describe("tombstone two-machine simulation", () => {
  // Most important test: replays the exact bug scenario the user hit.
  // Machine A has apps [alpha, beta]. Machine B has apps [alpha, gamma].
  // B pushes, then A pulls. Old code: A's beta gets deleted. New code:
  // A's beta survives because nothing tombstoned it.

  it("machine-only app survives a pull from a machine that never had it", async () => {
    // === MACHINE A ===
    const aRoot = mkdtempSync(join(tmpdir(), "tomb-A-"));
    const aApps = join(aRoot, "workspace", "apps");
    mkdirSync(join(aApps, "alpha"), { recursive: true });
    mkdirSync(join(aApps, "beta"), { recursive: true });

    // === MACHINE B ===
    const bRoot = mkdtempSync(join(tmpdir(), "tomb-B-"));
    const bApps = join(bRoot, "workspace", "apps");
    mkdirSync(join(bApps, "alpha"), { recursive: true });
    mkdirSync(join(bApps, "gamma"), { recursive: true });

    // === SHARED SYNC REPO (simulates the git-backed sync-repo) ===
    const sharedSync = mkdtempSync(join(tmpdir(), "tomb-sync-"));
    const aPaths = pathsFor(aRoot, sharedSync);
    const bPaths = pathsFor(bRoot, sharedSync);

    try {
      // B pushes first — initial run, no tombstones written
      push(bPaths);
      // A pushes — also initial run, no tombstones written
      push(aPaths);

      // A pulls (applies tombstones from shared sync). No tombstones exist
      // → beta survives.
      await pull(aPaths);
      expect(existsSync(join(aApps, "beta"))).toBe(true);
      // alpha and gamma still on respective machines
      expect(existsSync(join(aApps, "alpha"))).toBe(true);
      expect(existsSync(join(bApps, "gamma"))).toBe(true);
    } finally {
      rmSync(aRoot, { recursive: true, force: true });
      rmSync(bRoot, { recursive: true, force: true });
      rmSync(sharedSync, { recursive: true, force: true });
    }
  });

  it("intentional deletion on A propagates to B (the feature still works)", async () => {
    const aRoot = mkdtempSync(join(tmpdir(), "tomb-A2-"));
    const aApps = join(aRoot, "workspace", "apps");
    mkdirSync(join(aApps, "alpha"), { recursive: true });
    mkdirSync(join(aApps, "obsolete"), { recursive: true });

    const bRoot = mkdtempSync(join(tmpdir(), "tomb-B2-"));
    const bApps = join(bRoot, "workspace", "apps");
    mkdirSync(join(bApps, "alpha"), { recursive: true });
    mkdirSync(join(bApps, "obsolete"), { recursive: true });
    mkdirSync(join(bApps, "machine-b-only"), { recursive: true });

    const sharedSync = mkdtempSync(join(tmpdir(), "tomb-sync2-"));
    const aPaths = pathsFor(aRoot, sharedSync);
    const bPaths = pathsFor(bRoot, sharedSync);

    try {
      // A's first push (baseline)
      push(aPaths);

      // A intentionally deletes 'obsolete' and pushes again
      rmSync(join(aApps, "obsolete"), { recursive: true });
      const r = push(aPaths);
      expect(r.newTombstones).toEqual(["obsolete"]);

      // B pulls + applies tombstones. obsolete should be gone, alpha + machine-b-only stay.
      await pull(bPaths);
      expect(existsSync(join(bApps, "obsolete"))).toBe(false);
      expect(existsSync(join(bApps, "alpha"))).toBe(true);
      expect(existsSync(join(bApps, "machine-b-only"))).toBe(true);
    } finally {
      rmSync(aRoot, { recursive: true, force: true });
      rmSync(bRoot, { recursive: true, force: true });
      rmSync(sharedSync, { recursive: true, force: true });
    }
  });
});

describe("tombstone push — resurrection", () => {
  // Without resurrection-clearing, a deleted-then-recreated app keeps getting
  // wiped on every pull anywhere in the fleet because the old tombstone
  // lingers in sync-repo.

  it("clears a stale tombstone when the app exists locally again", () => {
    makeApp("alpha"); makeApp("beta");
    push(paths);
    removeApp("beta");
    const r1 = push(paths);
    expect(r1.newTombstones).toEqual(["beta"]);
    expect(existsSync(join(tombstonesDir, "beta.json"))).toBe(true);

    // beta resurrected with same name
    rebuildApp("beta");
    const r2 = push(paths);
    expect(r2.clearedTombstones).toEqual(["beta"]);
    expect(r2.newTombstones).toHaveLength(0);
    expect(existsSync(join(tombstonesDir, "beta.json"))).toBe(false);
  });

  it("only clears tombstones for resurrected apps, not for apps still gone", () => {
    makeApp("alpha"); makeApp("beta"); makeApp("gamma");
    push(paths);
    removeApp("beta"); removeApp("gamma");
    push(paths);
    expect(existsSync(join(tombstonesDir, "beta.json"))).toBe(true);
    expect(existsSync(join(tombstonesDir, "gamma.json"))).toBe(true);

    // Only beta resurrected; gamma stays gone
    rebuildApp("beta");
    const r = push(paths);
    expect(r.clearedTombstones).toEqual(["beta"]);
    expect(existsSync(join(tombstonesDir, "beta.json"))).toBe(false);
    expect(existsSync(join(tombstonesDir, "gamma.json"))).toBe(true);
  });

  it("noop when no tombstones exist (clearedTombstones stays empty)", () => {
    makeApp("alpha");
    push(paths);
    makeApp("beta");
    const r = push(paths);
    expect(r.clearedTombstones).toHaveLength(0);
    expect(r.newTombstones).toHaveLength(0);
  });
});

describe("tombstone push — sync-repo cleanup", () => {
  // additiveOnly mirroring leaves dead app trees in sync-repo. When we
  // tombstone an app, prune its sync-repo dir in the same step so storage
  // doesn't grow monotonically.

  it("prunes sync-repo's app tree when a tombstone is written", () => {
    const syncRepoAppsDir = paths.syncItemsDir;
    mkdirSync(join(syncRepoAppsDir, "alpha"), { recursive: true });
    writeFileSync(join(syncRepoAppsDir, "alpha", "index.html"), "<!-- alpha -->");
    mkdirSync(join(syncRepoAppsDir, "beta"), { recursive: true });
    writeFileSync(join(syncRepoAppsDir, "beta", "index.html"), "<!-- beta -->");

    makeApp("alpha"); makeApp("beta");
    push(paths);

    removeApp("beta");
    push(paths);

    expect(existsSync(join(syncRepoAppsDir, "beta"))).toBe(false);
    expect(existsSync(join(syncRepoAppsDir, "alpha"))).toBe(true);
  });

  it("safe when sync-repo doesn't have the app dir (already pruned, never pushed)", () => {
    const syncRepoAppsDir = paths.syncItemsDir;
    mkdirSync(syncRepoAppsDir, { recursive: true });

    makeApp("ghost");
    push(paths);
    removeApp("ghost");
    expect(() => push(paths)).not.toThrow();
    expect(existsSync(join(tombstonesDir, "ghost.json"))).toBe(true);
  });
});

describe("tombstone two-machine simulation — resurrection propagates correctly", () => {
  // The full lifecycle: A creates alpha, A deletes alpha (B's alpha removed
  // via tombstone), A recreates alpha, A pushes again. The tombstone must
  // be cleared so B's next pull doesn't re-delete alpha.

  it("recreated app on A clears tombstone so B can pick it back up", async () => {
    const aRoot = mkdtempSync(join(tmpdir(), "tomb-A3-"));
    const aApps = join(aRoot, "workspace", "apps");
    mkdirSync(join(aApps, "alpha"), { recursive: true });

    const bRoot = mkdtempSync(join(tmpdir(), "tomb-B3-"));
    const bApps = join(bRoot, "workspace", "apps");
    mkdirSync(join(bApps, "alpha"), { recursive: true });

    const sharedSync = mkdtempSync(join(tmpdir(), "tomb-sync3-"));
    const aPaths = pathsFor(aRoot, sharedSync);
    const bPaths = pathsFor(bRoot, sharedSync);

    try {
      // A baseline
      push(aPaths);

      // A deletes alpha → tombstone written
      rmSync(join(aApps, "alpha"), { recursive: true });
      const r1 = push(aPaths);
      expect(r1.newTombstones).toEqual(["alpha"]);

      // B pulls → alpha removed via tombstone
      await pull(bPaths);
      expect(existsSync(join(bApps, "alpha"))).toBe(false);

      // A recreates alpha → tombstone cleared
      mkdirSync(join(aApps, "alpha"), { recursive: true });
      const later = new Date(Date.now() + 5_000);
      utimesSync(join(aApps, "alpha"), later, later);
      const r2 = push(aPaths);
      expect(r2.clearedTombstones).toEqual(["alpha"]);
      expect(existsSync(join(aPaths.tombstonesDir, "alpha.json"))).toBe(false);

      // B's next pull: no tombstone for alpha. (A real pullDir would copy
      // A's new alpha into bApps; we don't simulate pullDir, but the
      // load-bearing fact is that applyTombstones does nothing.)
      const removed = await pull(bPaths);
      expect(removed).toHaveLength(0);
    } finally {
      rmSync(aRoot, { recursive: true, force: true });
      rmSync(bRoot, { recursive: true, force: true });
      rmSync(sharedSync, { recursive: true, force: true });
    }
  });
});

describe("tombstone pull — only a .json file names an app", () => {
  it("removes the tombstoned app and leaves every other app when library and pin tombstones sit in subfolders", async () => {
    // "b" is what is left of "brands" without a five-letter extension, and
    // nothing is left of "pins": that would be the apps folder itself.
    makeApp("gone"); makeApp("alpha"); makeApp("b"); makeApp("acme"); makeApp("sidebar-app");
    aSecondLater(() => tombstoneEagerly(tombstonesDir, "gone"));
    tombstoneEagerly(join(tombstonesDir, "brands"), "acme");
    tombstoneEagerly(join(tombstonesDir, "pins"), "sidebar-app");

    expect(await pull(paths)).toEqual(["gone"]);

    expect(existsSync(appsDir)).toBe(true);
    expect(entries(appsDir)).toEqual(["acme", "alpha", "b", "sidebar-app"]);
    for (const name of entries(appsDir)) {
      expect(readFileSync(join(appsDir, name, "index.html"), "utf-8")).toBe(`<!-- ${name} -->`);
    }
  });

  it("ignores a file with another extension of the same length", async () => {
    makeApp("alpha"); makeApp("beta");
    mkdirSync(tombstonesDir, { recursive: true });
    writeFileSync(join(tombstonesDir, "alpha.yaml"), "name: alpha");

    expect(await pull(paths)).toEqual([]);

    expect(entries(appsDir)).toEqual(["alpha", "beta"]);
    expect(existsSync(join(appsDir, "alpha", "index.html"))).toBe(true);
  });
});

describe("tombstone push then pull — rebuilt or still deleted", () => {
  it("leaves an app rebuilt under the same name in place", async () => {
    makeApp("alpha"); makeApp("beta");
    push(paths);
    removeApp("beta");
    push(paths);
    expect(entries(tombstonesDir)).toEqual(["beta.json"]);

    rebuildApp("beta");
    push(paths);
    expect(entries(tombstonesDir)).toEqual([]);

    expect(await pull(paths)).toEqual([]);
    expect(readFileSync(join(appsDir, "beta", "index.html"), "utf-8")).toBe("<!-- beta -->");
  });

  it("keeps the tombstone of an app that was not rebuilt, and removes it on the other computer", async () => {
    const other = pathsFor(join(tmpRoot, "other-computer"), join(tmpRoot, "sync-repo"));
    for (const name of ["alpha", "beta"]) {
      makeApp(name);
      mkdirSync(join(other.appsDir, name), { recursive: true });
      writeFileSync(join(other.appsDir, name, "index.html"), `<!-- other ${name} -->`);
    }
    push(paths);
    removeApp("beta");
    push(paths);
    push(paths);
    expect(entries(tombstonesDir)).toEqual(["beta.json"]);

    expect(await pull(other)).toEqual(["beta"]);
    expect(entries(other.appsDir)).toEqual(["alpha"]);
    expect(readFileSync(join(other.appsDir, "alpha", "index.html"), "utf-8")).toBe("<!-- other alpha -->");
  });
});

describe("what is missing is not always deleted", () => {
  const past = (path: string): void => { const t = new Date(Date.now() - 3_600_000); utimesSync(path, t, t); };

  it("as many apps gone at once as the push guard refuses are kept in the repo, not tombstoned", () => {
    for (const name of ["a", "b", "c", "d"]) makeApp(name);
    push(paths);
    for (const name of ["a", "b", "c", "d"]) mkdirSync(join(paths.syncItemsDir, name), { recursive: true });
    for (const name of ["a", "b", "c"]) removeApp(name);

    expect(writeTombstonesForDeletedApps(paths)).toEqual(["a", "b", "c"]);

    expect(entries(tombstonesDir)).toEqual([]);
    expect(entries(paths.syncItemsDir)).toEqual(["a", "b", "c", "d"]);
  });

  it("nor is a single app when the folder holding the apps is gone", () => {
    makeApp("a");
    push(paths);
    rmSync(appsDir, { recursive: true });

    expect(writeTombstonesForDeletedApps(paths)).toEqual(["a"]);
    expect(entries(tombstonesDir)).toEqual([]);
  });

  it("apps deleted in the app do not count toward the limit, whatever their number", () => {
    for (const name of ["a", "b", "c", "d", "e"]) makeApp(name);
    push(paths);
    for (const name of ["a", "b", "c", "d"]) removeApp(name);
    for (const name of ["a", "b", "c"]) tombstoneEagerly(tombstonesDir, name);

    // d was deleted by hand: one, like any other day.
    expect(writeTombstonesForDeletedApps(paths)).toEqual([]);
    expect(entries(tombstonesDir)).toEqual(["a.json", "b.json", "c.json", "d.json"]);
  });

  it("an existing tombstone keeps its date", () => {
    makeApp("a"); makeApp("b");
    push(paths);
    removeApp("a");
    mkdirSync(tombstonesDir, { recursive: true });
    const written = JSON.stringify({ name: "a", deletedAt: "2026-01-01T00:00:00.000Z", deletedBy: "here" });
    writeFileSync(join(tombstonesDir, "a.json"), written);

    writeTombstonesForDeletedApps(paths);

    expect(readFileSync(join(tombstonesDir, "a.json"), "utf-8")).toBe(written);
  });

  it("a push from a computer that still has the old copy does not undo another computer's deletion", async () => {
    makeApp("a"); makeApp("b");
    push(paths);
    aSecondLater(() => tombstoneEagerly(tombstonesDir, "a")); // arrived from the other computer

    expect(push(paths).clearedTombstones).toEqual([]);
    expect(await pull(paths)).toEqual(["a"]);
  });

  it("a pull keeps an app put back from the trash with its old dates", async () => {
    makeApp("a");
    past(join(appsDir, "a", "index.html"));
    past(join(appsDir, "a"));
    const trashed = join(tmpRoot, "trashed-a");
    mkdirSync(tombstonesDir, { recursive: true });
    renameSync(join(appsDir, "a"), trashed);
    writeFileSync(join(tombstonesDir, "a.json"), JSON.stringify({ name: "a", deletedAt: new Date(Date.now() - 1_000).toISOString() }));
    renameSync(trashed, join(appsDir, "a"));

    expect(await pull(paths)).toEqual([]);
  });
});
