// A code worker on a plain folder edited it with no gate, review or undo. Its
// work now goes through a mirror repo of LAX's own and is copied back, never
// over the owner's own edits, and no .git ever lands in the folder.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderRepoFor, forgetFolderLanding, landInFolder, landsUncheckedInFolder, mergeAndLandInFolder, noteFolderLanding, worksOnFolderMirror, type MirrorMerge } from "./folder-repo.js";

const roots: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "lax-folder-repo-"));
  roots.push(d);
  return d;
}
afterEach(() => { for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }); });

const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
const tip = (repoRoot: string): string => execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();

/** A worker's merge into the mirror, as mergeWorktree reports it: main before and after. */
function mergeInMirror(repoRoot: string, edit: () => void): MirrorMerge {
  const before = tip(repoRoot);
  edit();
  execFileSync("git", ["add", "-A"], { cwd: repoRoot });
  execFileSync("git", [...id, "commit", "-q", "-m", "worker"], { cwd: repoRoot });
  return { before, after: tip(repoRoot) };
}

/** A run's merge and its copy back, as the Handler runs them. */
async function mergeAndLand(agentId: string, repoRoot: string, edit: () => void): Promise<string> {
  const { folderNote } = await mergeAndLandInFolder(agentId, async () => ({ result: null, added: mergeInMirror(repoRoot, edit) }));
  return folderNote;
}

function folderWith(files: Record<string, string>): string {
  const folder = tempDir();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(folder, path, ".."), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
}

describe("a code worker on a plain folder", () => {
  it("works on a mirror outside it, which leaves out installs and gets no .git in the folder", async () => {
    const folder = folderWith({ "index.html": "<p>hi</p>", "node_modules/x/i.js": "x", "src/app.js": "a" });
    const repo = await folderRepoFor(folder, tempDir());
    expect(existsSync(join(folder, ".git"))).toBe(false);
    expect(readFileSync(join(repo.repoRoot, "src/app.js"), "utf8")).toBe("a");
    expect(existsSync(join(repo.repoRoot, "node_modules"))).toBe(false);
    // Brought up to the folder each time: an owner edit since shows in the next base.
    const first = tip(repo.repoRoot);
    writeFileSync(join(folder, "src/app.js"), "b");
    const again = await folderRepoFor(folder, join(repo.repoRoot, "..", ".."));
    expect(again.repoRoot).toBe(repo.repoRoot);
    expect(tip(again.repoRoot)).not.toBe(first);
  });

  it("has what merged copied into the folder: changed, new and deleted files", async () => {
    const folder = folderWith({ "a.txt": "one", "gone.txt": "bye" });
    const repo = await folderRepoFor(folder, tempDir());
    noteFolderLanding("agent-1", repo);
    expect(worksOnFolderMirror("agent-1")).toBe(true);
    const note = await mergeAndLand("agent-1", repo.repoRoot, () => {
      writeFileSync(join(repo.repoRoot, "a.txt"), "two");
      writeFileSync(join(repo.repoRoot, "new.txt"), "new");
      rmSync(join(repo.repoRoot, "gone.txt"));
    });
    expect(note).toContain("Copied 3 file(s)");
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("two");
    expect(readFileSync(join(folder, "new.txt"), "utf8")).toBe("new");
    expect(existsSync(join(folder, "gone.txt"))).toBe(false);
    expect(worksOnFolderMirror("agent-1")).toBe(false);
  });

  it("copies files whose names have accents, spaces or another script, and deletes them too", async () => {
    const folder = folderWith({ "caf\u00e9 menu.txt": "one", "alt/gel\u00f6scht.txt": "bye" });
    const repo = await folderRepoFor(folder, tempDir());
    noteFolderLanding("agent-names", repo);
    const note = await mergeAndLand("agent-names", repo.repoRoot, () => {
      writeFileSync(join(repo.repoRoot, "caf\u00e9 menu.txt"), "two");
      writeFileSync(join(repo.repoRoot, "\u65e5\u672c\u8a9e.md"), "new");
      rmSync(join(repo.repoRoot, "alt/gel\u00f6scht.txt"));
    });
    expect(note).toContain("Copied 3 file(s)");
    expect(readFileSync(join(folder, "caf\u00e9 menu.txt"), "utf8")).toBe("two");
    expect(readFileSync(join(folder, "\u65e5\u672c\u8a9e.md"), "utf8")).toBe("new");
    expect(existsSync(join(folder, "alt/gel\u00f6scht.txt"))).toBe(false);
  });

  it("copies nothing over a file the owner changed while it ran, and says where the work is", async () => {
    const folder = folderWith({ "a.txt": "one", "b.txt": "b" });
    const repo = await folderRepoFor(folder, tempDir());
    const merge = mergeInMirror(repo.repoRoot, () => {
      writeFileSync(join(repo.repoRoot, "a.txt"), "worker");
      writeFileSync(join(repo.repoRoot, "b.txt"), "worker b");
    });
    writeFileSync(join(folder, "a.txt"), "owner");
    const landed = await landInFolder(repo, merge);
    expect(landed).toMatchObject({ conflicts: ["a.txt"], at: merge.after });
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("owner");
    expect(readFileSync(join(folder, "b.txt"), "utf8")).toBe("b");
  });

  it("lands a file the owner already made the same as the worker wrote", async () => {
    const folder = folderWith({ "a.txt": "one" });
    const repo = await folderRepoFor(folder, tempDir());
    const merge = mergeInMirror(repo.repoRoot, () => writeFileSync(join(repo.repoRoot, "a.txt"), "two"));
    writeFileSync(join(folder, "a.txt"), "two");
    expect(await landInFolder(repo, merge)).toEqual({ files: 1 });
  });

  // The owner's call (2026-12-14): unchecked work in a plain folder lands, as a Claude Code worker's does.
  it("lands work no check could settle, and keeps work a check faulted; a repo run's unchecked work stays kept", async () => {
    const repo = await folderRepoFor(folderWith({ "a.txt": "x" }), tempDir());
    noteFolderLanding("agent-2", repo);
    expect(landsUncheckedInFolder("agent-2", { unchecked: true })).toBe(true);
    expect(landsUncheckedInFolder("agent-2", {})).toBe(false);
    expect(landsUncheckedInFolder("agent-on-a-repo", { unchecked: true })).toBe(false);
    forgetFolderLanding("agent-2");
  });

  it("just merges a run on a real repo, and one that merged nothing", async () => {
    const onRepo = await mergeAndLandInFolder("agent-on-a-repo", async () => ({ result: "merged", added: { before: "a", after: "b" } }));
    expect(onRepo).toEqual({ result: "merged", folderNote: "" });
    const repo = await folderRepoFor(folderWith({ "a.txt": "x" }), tempDir());
    noteFolderLanding("agent-3", repo);
    expect(await mergeAndLandInFolder("agent-3", async () => ({ result: 0, added: null }))).toEqual({ result: 0, folderNote: "" });
    forgetFolderLanding("agent-3");
  });
});

// A lead that hands modules to several workers keeps writing its own files in
// the folder meanwhile, and each worker's start records the folder as it is.
describe("several workers on one plain folder while its lead keeps editing it", () => {
  it("copies each worker's own files, whatever the lead changed between and after their starts", async () => {
    const folder = folderWith({ "lead.txt": "v1", "a.txt": "a", "b.txt": "b" });
    const lax = tempDir();
    const forA = await folderRepoFor(folder, lax);
    noteFolderLanding("worker-a", forA);
    writeFileSync(join(folder, "lead.txt"), "v2");
    const forB = await folderRepoFor(folder, lax);
    noteFolderLanding("worker-b", forB);
    writeFileSync(join(folder, "lead.txt"), "v3");

    expect(await mergeAndLand("worker-a", forA.repoRoot, () => writeFileSync(join(forA.repoRoot, "a.txt"), "A"))).toContain("Copied 1 file(s)");
    writeFileSync(join(folder, "lead.txt"), "v4");
    expect(await mergeAndLand("worker-b", forB.repoRoot, () => writeFileSync(join(forB.repoRoot, "b.txt"), "B"))).toContain("Copied 1 file(s)");

    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("A");
    expect(readFileSync(join(folder, "b.txt"), "utf8")).toBe("B");
    expect(readFileSync(join(folder, "lead.txt"), "utf8")).toBe("v4");
  });

  it("still refuses a file a worker changed that the lead changed too, and names that file only", async () => {
    const folder = folderWith({ "lead.txt": "v1", "shared.txt": "s1" });
    const lax = tempDir();
    const forA = await folderRepoFor(folder, lax);
    writeFileSync(join(folder, "lead.txt"), "v2");
    await folderRepoFor(folder, lax);
    writeFileSync(join(folder, "lead.txt"), "v3");
    writeFileSync(join(folder, "shared.txt"), "lead's");
    const merge = mergeInMirror(forA.repoRoot, () => writeFileSync(join(forA.repoRoot, "shared.txt"), "worker's"));
    expect(await landInFolder(forA, merge)).toMatchObject({ conflicts: ["shared.txt"] });
    expect(readFileSync(join(folder, "shared.txt"), "utf8")).toBe("lead's");
  });

  it("lands on top of what another worker's merge already put in the folder", async () => {
    const folder = folderWith({ "shared.txt": "s1" });
    const lax = tempDir();
    const forA = await folderRepoFor(folder, lax);
    noteFolderLanding("worker-a", forA);
    const forB = await folderRepoFor(folder, lax);
    noteFolderLanding("worker-b", forB);
    await mergeAndLand("worker-a", forA.repoRoot, () => writeFileSync(join(forA.repoRoot, "shared.txt"), "s2"));
    expect(await mergeAndLand("worker-b", forB.repoRoot, () => writeFileSync(join(forB.repoRoot, "shared.txt"), "s3"))).toContain("Copied 1 file(s)");
    expect(readFileSync(join(folder, "shared.txt"), "utf8")).toBe("s3");
  });

  it("makes a worker's start wait for a merge that has not reached the folder yet", async () => {
    const folder = folderWith({ "a.txt": "a" });
    const lax = tempDir();
    const forA = await folderRepoFor(folder, lax);
    noteFolderLanding("worker-a", forA);
    let nextStart: Promise<unknown> = Promise.resolve();
    const { folderNote } = await mergeAndLandInFolder("worker-a", async () => {
      const added = mergeInMirror(forA.repoRoot, () => writeFileSync(join(forA.repoRoot, "new.txt"), "new"));
      // Another worker starts now. Unheld, it would bring the mirror back to a
      // folder that has no new.txt yet, and the copy below would find it gone.
      nextStart = folderRepoFor(folder, lax);
      await new Promise((r) => setTimeout(r, 300));
      return { result: null, added };
    });
    await nextStart;
    expect(folderNote).toContain("Copied 1 file(s)");
    expect(readFileSync(join(folder, "new.txt"), "utf8")).toBe("new");
    expect(readFileSync(join(forA.repoRoot, "new.txt"), "utf8")).toBe("new");
  });
});
