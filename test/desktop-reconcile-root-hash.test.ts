/**
 * runReconcile hashes the root src/ only when the server dist is stale, the one
 * case the hash decides (whether to rebuild). After an update the stored
 * manifest never matches, and hashing src/ read every file: 5.7-8.3 s of a
 * 7.4 GB Ryzen 3's launch (2026-12-03), for a dist the update had already built.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  stored: null as Record<string, unknown> | null,
  saved: [] as Array<Record<string, unknown>>,
  serverFresh: true,
  hashed: [] as string[],
  steps: [] as string[][],
}));

vi.mock("../desktop/src/reconcile-hash", async (orig) => ({
  ...(await orig<typeof import("../desktop/src/reconcile-hash")>()),
  loadState: () => h.stored,
  saveState: (s: Record<string, unknown>) => { h.saved.push(s); },
  sha256File: (p: string) => `lock:${p.includes("desktop") ? "desktop" : "root"}`,
  srcTreeHashCached: async (dir: string) => {
    const which = /desktop[\\/]src$/.test(dir) ? "desktop" : "root";
    h.hashed.push(which);
    return { hash: `${which}-now`, manifest: [{ path: `${which}/a.ts`, size: 2, mtimeMs: 2 }] };
  },
  depsInstalled: () => true,
  foreignPmCorruption: () => null,
  readDesktopPrebuildMarker: () => null,
  clearDesktopPrebuildMarker: () => {},
}));
vi.mock("../desktop/src/dist-freshness", () => ({
  serverDistIsFresh: async () => h.serverFresh,
  desktopDistIsFresh: async () => true,
  desktopDistMtimeFresh: async () => true,
}));
vi.mock("../desktop/src/reconcile-build", () => ({
  firstUnparseableJs: () => null,
  rebuildDesktopDist: async () => {},
  runStep: async (_cmd: string, args: string[]) => { h.steps.push(args); },
}));
vi.mock("../desktop/src/reconcile-surface", () => ({ surfaceForeignPmRewrite: () => {} }));

const { runReconcile } = await import("../desktop/src/reconcile");

const OLD_ROOT = { rootSrc: "root-before-update", rootSrcManifest: [{ path: "root/a.ts", size: 1, mtimeMs: 1 }] };
const steady = () => ({
  version: 2, rootLock: "lock:root", desktopLock: "lock:desktop",
  desktopSrc: "desktop-now", desktopSrcManifest: [], ...OLD_ROOT, lastReconciledAt: "x",
});

beforeEach(() => {
  h.stored = null; h.saved = []; h.serverFresh = true; h.hashed = []; h.steps = [];
});

describe("runReconcile: the root src hash", () => {
  it("is not taken when the server dist is fresh (after an update), and the stored pair is kept", async () => {
    h.stored = steady();
    await runReconcile({ projectRoot: "/lax" });
    expect(h.hashed).toEqual(["desktop"]);
    expect(h.steps).toEqual([]);
    expect(h.saved[0]).toMatchObject(OLD_ROOT);
  });

  it("is taken when the dist is stale; src changed, so the server is rebuilt and the new hash recorded", async () => {
    h.stored = steady();
    h.serverFresh = false;
    await runReconcile({ projectRoot: "/lax" });
    expect(h.hashed).toEqual(["desktop", "root"]);
    expect(h.steps).toContainEqual(["run", "build:runtime"]);
    expect(h.saved[0]).toMatchObject({ rootSrc: "root-now", rootSrcManifest: [{ path: "root/a.ts", size: 2, mtimeMs: 2 }] });
  });

  it("a stale dist with src unchanged since its baseline is not rebuilt, and the manifest is refreshed", async () => {
    h.stored = { ...steady(), rootSrc: "root-now" };
    h.serverFresh = false;
    await runReconcile({ projectRoot: "/lax" });
    expect(h.steps).toEqual([]);
    expect(h.saved[0]).toMatchObject({ rootSrc: "root-now", rootSrcManifest: [{ path: "root/a.ts", size: 2, mtimeMs: 2 }] });
  });

  it("first launch records no root baseline, so a later stale dist reads as changed and rebuilds", async () => {
    await runReconcile({ projectRoot: "/lax" });
    expect(h.hashed).toEqual(["desktop"]);
    expect(h.saved[0].rootSrc).toBeUndefined();

    h.stored = h.saved[0]; h.saved = []; h.hashed = []; h.serverFresh = false;
    await runReconcile({ projectRoot: "/lax" });
    expect(h.steps).toContainEqual(["run", "build:runtime"]);
    expect(h.saved[0].rootSrc).toBe("root-now");
  });
});
