// 2026-12-25: a campaign's workers left 59 empty folders in the user's
// workspace, 3.6 GB of reader scratch in the temp directory and 62 mirrors of
// plain folders. The harness made every one of them and removed none.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { folderRepoFor, forgetFolderLanding, noteFolderLanding, pruneOrphanMirrors } from "./folder-repo.js";
import { LEFTOVER_KEPT_MS, dropEmptyScratch, holdRunFolder, makeRunFolder, releaseRunFolders, scratchFolderFor, sweepRunLeftovers } from "./run-folders.js";

const BASE = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-run-folders-")));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const aWeekOn = (): number => Date.now() + LEFTOVER_KEPT_MS + 60_000;

describe("a folder the harness made where the user works", () => {
  it("goes when its run ends having left nothing in it, with the empty folders made above it", () => {
    const dir = join(BASE, "project-a", "tmp", "worker-1");
    mkdirSync(join(BASE, "project-a"));
    makeRunFolder(dir);
    holdRunFolder("run-1", dir);
    releaseRunFolders("run-1");
    expect(existsSync(join(BASE, "project-a", "tmp"))).toBe(false);
    expect(existsSync(join(BASE, "project-a"))).toBe(true);
  });

  it("stays, and is the user's from then on, once something is in it", async () => {
    const dir = join(BASE, "kept");
    makeRunFolder(dir);
    holdRunFolder("run-2", dir);
    writeFileSync(join(dir, "report.md"), "done");
    releaseRunFolders("run-2");
    expect(existsSync(join(dir, "report.md"))).toBe(true);
    // Emptied by the user later, it is theirs: no later pass takes it.
    rmSync(join(dir, "report.md"));
    await sweepRunLeftovers(aWeekOn(), join(BASE, "no-scratch-here"));
    expect(existsSync(dir)).toBe(true);
  });

  it("waits for the last of the runs working in it", () => {
    const dir = join(BASE, "shared");
    makeRunFolder(dir);
    holdRunFolder("run-3", dir);
    holdRunFolder("run-4", dir);
    releaseRunFolders("run-3");
    expect(existsSync(dir)).toBe(true);
    releaseRunFolders("run-4");
    expect(existsSync(dir)).toBe(false);
  });

  it("is not removed from under a run when another run ends", () => {
    const mine = join(BASE, "still-working");
    const done = join(BASE, "finished");
    makeRunFolder(mine);
    makeRunFolder(done);
    holdRunFolder("run-5", mine);
    holdRunFolder("run-6", done);
    releaseRunFolders("run-6");
    expect(existsSync(done)).toBe(false);
    expect(existsSync(mine)).toBe(true);
    releaseRunFolders("run-5");
  });

  it("goes at the next pass when its run never ended: the app stopped under it", async () => {
    const dir = join(BASE, "cut-off", "worker");
    makeRunFolder(dir);
    // No hold survives a restart, so none is taken here.
    expect((await sweepRunLeftovers(Date.now(), join(BASE, "no-scratch-here"))).folders).toBe(2);
    expect(existsSync(join(BASE, "cut-off"))).toBe(false);
  });

  it("is never one that was there before: holding and releasing it changes nothing", () => {
    const dir = join(BASE, "owners-own");
    mkdirSync(dir);
    makeRunFolder(dir);
    holdRunFolder("run-7", dir);
    releaseRunFolders("run-7");
    expect(existsSync(dir)).toBe(true);
  });
});

describe("a run's own scratch", () => {
  it("is in the temp directory, apart for readers and for runs given no folder", () => {
    expect(scratchFolderFor("run", "agent-1")).toBe(join(tmpdir(), "lax-run-scratch", "agent-1"));
    expect(scratchFolderFor("reader", "abc")).toBe(join(tmpdir(), "lax-reader-scratch", "abc"));
  });

  it("goes with the run when empty, and a week later when it holds files", async () => {
    const scratchBase = join(BASE, "temp");
    const empty = join(scratchBase, "lax-run-scratch", "left-empty");
    const notes = join(scratchBase, "lax-reader-scratch", "with-notes");
    mkdirSync(empty, { recursive: true });
    mkdirSync(join(notes, "cache"), { recursive: true });
    writeFileSync(join(notes, "cache", "notes.md"), "found it");
    dropEmptyScratch(empty);
    dropEmptyScratch(notes);
    expect(existsSync(empty)).toBe(false);
    expect(existsSync(notes)).toBe(true);

    expect((await sweepRunLeftovers(Date.now(), scratchBase)).scratch).toBe(0);
    expect(existsSync(notes)).toBe(true);
    expect((await sweepRunLeftovers(aWeekOn(), scratchBase)).scratch).toBe(1);
    expect(existsSync(notes)).toBe(false);
  });
});

describe("the mirror of a plain folder", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

  async function mirrored(name: string): Promise<{ folder: string; laxDir: string; repoRoot: string }> {
    const folder = join(BASE, name);
    const laxDir = join(BASE, `${name}-lax`);
    mkdirSync(folder);
    writeFileSync(join(folder, "index.html"), "<p>hi</p>");
    const { repoRoot } = await folderRepoFor(folder, laxDir);
    return { folder, laxDir, repoRoot };
  }

  it("is kept while its folder is there, and for a week after it is gone", async () => {
    const m = await mirrored("site");
    expect(await pruneOrphanMirrors(aWeekOn(), m.laxDir)).toBe(0);
    rmSync(m.folder, { recursive: true, force: true });
    expect(await pruneOrphanMirrors(Date.now() - LEFTOVER_KEPT_MS, m.laxDir)).toBe(0);
    expect(existsSync(m.repoRoot)).toBe(true);
    expect(await pruneOrphanMirrors(aWeekOn(), m.laxDir)).toBe(1);
    expect(existsSync(m.repoRoot)).toBe(false);
  });

  it("is kept while a run is landing in it, and when its folder's drive is not there", async () => {
    const m = await mirrored("landing");
    rmSync(m.folder, { recursive: true, force: true });
    noteFolderLanding("agent-landing", { folder: m.folder, repoRoot: m.repoRoot });
    expect(await pruneOrphanMirrors(aWeekOn(), m.laxDir)).toBe(0);
    forgetFolderLanding("agent-landing");

    // A mirror whose folder was on a drive that is not plugged in.
    const absent = process.platform === "win32" ? "B:\\away\\project" : null;
    if (absent && !existsSync(parse(absent).root)) {
      writeFileSync(join(m.repoRoot, ".git", "lax-source-folder"), absent);
      expect(await pruneOrphanMirrors(aWeekOn(), m.laxDir)).toBe(0);
      writeFileSync(join(m.repoRoot, ".git", "lax-source-folder"), m.folder);
    }
    expect(await pruneOrphanMirrors(aWeekOn(), m.laxDir)).toBe(1);
  });

  it("is left alone when it does not say which folder it mirrors", async () => {
    const laxDir = join(BASE, "foreign-lax");
    const stray = join(laxDir, "folder-repos", "not-a-mirror");
    mkdirSync(stray, { recursive: true });
    git(stray, "init", "-q");
    expect(await pruneOrphanMirrors(aWeekOn(), laxDir)).toBe(0);
    expect(existsSync(stray)).toBe(true);
  });
});
