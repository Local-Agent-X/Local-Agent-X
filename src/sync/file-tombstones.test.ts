// A file deleted inside an app came back on every startup pull: the sync copy
// still had it, and a file missing locally read as new from another machine.
// A build's lead deleted `_spec-import` three times; after each restart it was
// back (Shop Helper, 2026-11-29). Two machines share one sync copy here, with
// the same push and pull steps push-files.ts and pull-misc.ts run.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyFileTombstones, fileSyncPaths, pullSkips, readFileTombstones, readSyncedFiles, recordFileDeletions, recordSyncedFiles,
  type FileSyncPaths,
} from "./file-tombstones.js";
import { mirrorDir, pullDir } from "./mirror.js";

let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "lax-file-tombstones-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

interface Machine { paths: FileSyncPaths; trashed: string[] }

function machine(name: string): Machine {
  const workspace = join(root, name, "workspace");
  mkdirSync(workspace, { recursive: true });
  return { paths: fileSyncPaths(join(root, name, "data"), join(root, "sync-repo"), workspace), trashed: [] };
}

async function push(m: Machine): Promise<string[]> {
  const deleted = await recordFileDeletions(m.paths);
  await mirrorDir(m.paths.workspace, m.paths.mirror, true);
  await recordSyncedFiles(m.paths, "push");
  return deleted;
}

async function pull(m: Machine): Promise<void> {
  if (existsSync(m.paths.mirror)) await pullDir(m.paths.mirror, m.paths.workspace, true, pullSkips(m.paths));
  await applyFileTombstones(m.paths, async (path) => { m.trashed.push(path); rmSync(path, { force: true }); });
  await recordSyncedFiles(m.paths, "pull");
}

function put(m: Machine, rel: string, text = "x", ageMs = 0): void {
  const path = join(m.paths.workspace, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  if (ageMs) { const t = new Date(Date.now() - ageMs); utimesSync(path, t, t); }
}

const has = (m: Machine, rel: string) => existsSync(join(m.paths.workspace, rel));
const SPEC = "apps/shop/_spec-import/shop-helper/spec.md";

describe("a file deleted inside an app", () => {
  it("stays deleted through a restart's pull, and reaches the other machine's trash", async () => {
    const a = machine("a");
    const b = machine("b");
    put(a, SPEC, "spec", 60_000);
    put(a, "apps/shop/keep.md");
    await push(a);
    await pull(b);
    expect(has(b, SPEC)).toBe(true);
    // b's copy is from before the deletion.
    utimesSync(join(b.paths.workspace, SPEC), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

    rmSync(join(a.paths.workspace, "apps/shop/_spec-import"), { recursive: true });
    // The restart pulls before anything is pushed.
    await pull(a);
    expect(has(a, SPEC)).toBe(false);
    expect(existsSync(join(a.paths.workspace, "apps/shop/_spec-import"))).toBe(false);

    expect(await push(a)).toEqual([SPEC]);
    expect(Object.keys(readFileTombstones(a.paths))).toEqual([SPEC]);
    expect(existsSync(join(a.paths.mirror, SPEC))).toBe(false);
    expect(existsSync(join(a.paths.mirror, "apps/shop/keep.md"))).toBe(true);

    await pull(b);
    expect(has(b, SPEC)).toBe(false);
    expect(b.trashed).toEqual([join(b.paths.workspace, SPEC)]);
    expect(has(b, "apps/shop/keep.md")).toBe(true);
  });

  it("is never copied back by a machine that still has it, and a copy written since is kept", async () => {
    const a = machine("a");
    const old = machine("old");
    put(a, SPEC, "spec", 60_000);
    await push(a);
    rmSync(join(a.paths.workspace, SPEC));
    await push(a);

    // A machine on older code puts it back in the mirror.
    put(old, SPEC, "spec", 120_000);
    await mirrorDir(old.paths.workspace, old.paths.mirror, true);
    await pull(a);
    expect(has(a, SPEC)).toBe(false);

    // The user writes the file again: it is new, and the tombstone goes.
    put(a, SPEC, "a new spec");
    await push(a);
    expect(readFileTombstones(a.paths)).toEqual({});
    expect(readFileSync(join(a.paths.mirror, SPEC), "utf-8")).toBe("a new spec");
  });

  it("a file only another machine has is still pulled in", async () => {
    const a = machine("a");
    const b = machine("b");
    put(a, "apps/shop/keep.md");
    await push(a);
    await pull(b);
    put(b, "apps/shop/new-on-b.md");
    await push(b);
    await pull(a);
    expect(has(a, "apps/shop/new-on-b.md")).toBe(true);
  });
});

describe("what is not recorded as a deletion", () => {
  it("nothing before a machine's first manifest", async () => {
    const a = machine("a");
    put(a, "apps/shop/keep.md");
    await mirrorDir(a.paths.workspace, a.paths.mirror, true);
    rmSync(join(a.paths.workspace, "apps/shop/keep.md"));
    expect(readSyncedFiles(a.paths)).toBeNull();
    expect(await push(a)).toEqual([]);
  });

  it("the files of an app deleted whole, which tombstones.ts carries", async () => {
    const a = machine("a");
    put(a, "apps/gone/index.html");
    put(a, "apps/shop/keep.md");
    await push(a);
    rmSync(join(a.paths.workspace, "apps/gone"), { recursive: true });
    expect(await push(a)).toEqual([]);
  });

  it("a workspace that lost most of its files at once", async () => {
    const a = machine("a");
    for (let i = 0; i < 150; i++) put(a, `apps/shop/page-${i}.md`);
    await push(a);
    for (let i = 0; i < 150; i++) rmSync(join(a.paths.workspace, `apps/shop/page-${i}.md`));
    expect(await push(a)).toEqual([]);
    expect(readFileTombstones(a.paths)).toEqual({});
    expect(existsSync(join(a.paths.mirror, "apps/shop/page-0.md"))).toBe(true);
  });
});
