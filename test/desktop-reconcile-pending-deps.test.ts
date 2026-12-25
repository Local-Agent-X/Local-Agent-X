/**
 * An update whose npm install was put off to the next launch is finished by
 * that launch. The launch alone could not tell: with no reconcile state it
 * records the new lockfile as installed, and after that nothing ever differs.
 * The record the update leaves (src/desktop-contract/deps-install-pending.ts)
 * is the real one, in this file's own data folder; npm is stood in.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pendingDepsInstall, recordDepsInstallPending } from "../src/desktop-contract/deps-install-pending.js";

const h = vi.hoisted(() => ({
  stored: null as Record<string, unknown> | null,
  saved: 0,
  missing: false,
  installs: [] as string[],
  npmFailsIn: null as string | null,
}));

vi.mock("../desktop/src/reconcile-hash", async (orig) => ({
  ...(await orig<typeof import("../desktop/src/reconcile-hash")>()),
  loadState: () => h.stored,
  saveState: () => { h.saved++; },
  sha256File: () => "lock",
  srcTreeHashCached: async () => ({ hash: "src", manifest: [] }),
  depsInstalled: () => !h.missing,
  foreignPmCorruption: () => null,
  readDesktopPrebuildMarker: () => null,
  clearDesktopPrebuildMarker: () => {},
}));
vi.mock("../desktop/src/dist-freshness", () => ({
  serverDistIsFresh: async () => true, desktopDistIsFresh: async () => true, desktopDistMtimeFresh: async () => true,
}));
vi.mock("../desktop/src/reconcile-build", () => ({
  firstUnparseableJs: () => null,
  rebuildDesktopDist: async () => {},
  runStep: async (_cmd: string, args: string[], cwd: string) => {
    expect(args.slice(0, 2)).toEqual(["install", "--no-save"]);
    h.installs.push(cwd);
    if (cwd === h.npmFailsIn) throw new Error("npm install exited 1");
  },
}));
vi.mock("../desktop/src/reconcile-surface", () => ({ surfaceForeignPmRewrite: () => {} }));

const { runReconcile } = await import("../desktop/src/reconcile");

const SETTLED = { version: 2, rootLock: "lock", desktopLock: "lock", desktopSrc: "src", desktopSrcManifest: [], lastReconciledAt: "x" };
const realDataDir = process.env.LAX_DATA_DIR;
let root = "";
let projectRoot = "";
let desktop = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-reconcile-pending-"));
  projectRoot = join(root, "install");
  desktop = join(projectRoot, "desktop");
  mkdirSync(desktop, { recursive: true });
  process.env.LAX_DATA_DIR = root;
  Object.assign(h, { stored: SETTLED, saved: 0, missing: false, installs: [], npmFailsIn: null });
});
afterEach(() => {
  if (realDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = realDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe.each([["a launch with a record of the last one", SETTLED], ["the first launch on record", null]])("%s", (_what, stored) => {
  beforeEach(() => { h.stored = stored; });

  it("installs nothing when nothing is owed", async () => {
    expect((await runReconcile({ projectRoot })).warnings).toEqual([]);
    expect(h.installs).toEqual([]);
  });

  it("runs the installs an update left, says so, and clears the record", async () => {
    recordDepsInstallPending(projectRoot, "npm error code EPERM");
    recordDepsInstallPending(desktop, "npm error code EBUSY");

    const result = await runReconcile({ projectRoot });

    expect(h.installs).toEqual([projectRoot, desktop]);
    expect(result.ranSteps).toEqual(expect.arrayContaining([
      "root npm install (left over from an update)", "desktop npm install (left over from an update)",
    ]));
    expect(pendingDepsInstall(projectRoot)).toBeNull();
    expect(pendingDepsInstall(desktop)).toBeNull();

    h.installs = [];
    await runReconcile({ projectRoot });
    expect(h.installs).toEqual([]);
  });

  it("starts the app with a warning when that install fails, and tries again next launch", async () => {
    recordDepsInstallPending(projectRoot, "npm error code EPERM");
    h.npmFailsIn = projectRoot;

    const result = await runReconcile({ projectRoot });

    expect(result.warnings).toEqual([expect.stringContaining("npm install exited 1")]);
    expect(pendingDepsInstall(projectRoot)).not.toBeNull();
    expect(h.saved).toBe(1);

    h.npmFailsIn = null;
    expect((await runReconcile({ projectRoot })).warnings).toEqual([]);
    expect(h.installs).toEqual([projectRoot, projectRoot]);
    expect(pendingDepsInstall(projectRoot)).toBeNull();
  });

  it("ignores an install owed to another copy of the app", async () => {
    const other = join(root, "other");
    mkdirSync(other);
    recordDepsInstallPending(other, "npm error code EPERM");
    await runReconcile({ projectRoot });
    expect(h.installs).toEqual([]);
    expect(pendingDepsInstall(other)).not.toBeNull();
  });

  it("still stops the launch when packages are missing and cannot be installed", async () => {
    h.missing = true;
    h.npmFailsIn = projectRoot;
    await expect(runReconcile({ projectRoot })).rejects.toThrow("npm install exited 1");
    expect(h.saved).toBe(0);
  });
});

it("still stops the launch when a changed lockfile cannot be installed, and clears the record when it can", async () => {
  h.stored = { ...SETTLED, rootLock: "older" };
  recordDepsInstallPending(projectRoot, "npm error code EPERM");
  h.npmFailsIn = projectRoot;
  await expect(runReconcile({ projectRoot })).rejects.toThrow("npm install exited 1");
  expect(pendingDepsInstall(projectRoot)).not.toBeNull();

  h.npmFailsIn = null;
  expect((await runReconcile({ projectRoot })).ranSteps).toEqual(["root npm install"]);
  expect(pendingDepsInstall(projectRoot)).toBeNull();
});
