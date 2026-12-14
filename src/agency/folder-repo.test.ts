// A code worker on a plain folder edited it with no gate, review or undo. Its
// work now goes through a mirror repo of LAX's own and is copied back, never
// over the owner's own edits, and no .git ever lands in the folder.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderRepoFor, landInFolder, landsUncheckedInFolder, landRunInFolder, noteFolderLanding, worksOnFolderMirror } from "./folder-repo.js";

const roots: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "lax-folder-repo-"));
  roots.push(d);
  return d;
}
afterEach(() => { for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }); });

const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
function commitInMirror(repoRoot: string, edit: () => void): void {
  edit();
  execFileSync("git", ["add", "-A"], { cwd: repoRoot });
  execFileSync("git", [...id, "commit", "-q", "-m", "worker"], { cwd: repoRoot });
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
    writeFileSync(join(folder, "src/app.js"), "b");
    const again = await folderRepoFor(folder, join(repo.repoRoot, "..", ".."));
    expect(again.repoRoot).toBe(repo.repoRoot);
    expect(again.baseSha).not.toBe(repo.baseSha);
  });

  it("has what merged copied into the folder: changed, new and deleted files", async () => {
    const folder = folderWith({ "a.txt": "one", "gone.txt": "bye" });
    const repo = await folderRepoFor(folder, tempDir());
    commitInMirror(repo.repoRoot, () => {
      writeFileSync(join(repo.repoRoot, "a.txt"), "two");
      writeFileSync(join(repo.repoRoot, "new.txt"), "new");
      rmSync(join(repo.repoRoot, "gone.txt"));
    });
    noteFolderLanding("agent-1", repo);
    expect(worksOnFolderMirror("agent-1")).toBe(true);
    expect(await landRunInFolder("agent-1")).toContain("Copied 3 file(s)");
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("two");
    expect(readFileSync(join(folder, "new.txt"), "utf8")).toBe("new");
    expect(existsSync(join(folder, "gone.txt"))).toBe(false);
    expect(worksOnFolderMirror("agent-1")).toBe(false);
  });

  it("copies nothing over a file the owner changed while it ran, and says where the work is", async () => {
    const folder = folderWith({ "a.txt": "one", "b.txt": "b" });
    const repo = await folderRepoFor(folder, tempDir());
    commitInMirror(repo.repoRoot, () => {
      writeFileSync(join(repo.repoRoot, "a.txt"), "worker");
      writeFileSync(join(repo.repoRoot, "b.txt"), "worker b");
    });
    writeFileSync(join(folder, "a.txt"), "owner");
    const landed = await landInFolder(repo);
    expect(landed).toMatchObject({ conflicts: ["a.txt"] });
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("owner");
    expect(readFileSync(join(folder, "b.txt"), "utf8")).toBe("b");
  });

  it("lands a file the owner already made the same as the worker wrote", async () => {
    const folder = folderWith({ "a.txt": "one" });
    const repo = await folderRepoFor(folder, tempDir());
    commitInMirror(repo.repoRoot, () => writeFileSync(join(repo.repoRoot, "a.txt"), "two"));
    writeFileSync(join(folder, "a.txt"), "two");
    expect(await landInFolder(repo)).toEqual({ files: 1 });
  });

  // The owner's call (2026-12-14): unchecked work in a plain folder lands, as a Claude Code worker's does.
  it("lands work no check could settle, and keeps work a check faulted; a repo run's unchecked work stays kept", async () => {
    const repo = await folderRepoFor(folderWith({ "a.txt": "x" }), tempDir());
    noteFolderLanding("agent-2", repo);
    expect(landsUncheckedInFolder("agent-2", { unchecked: true })).toBe(true);
    expect(landsUncheckedInFolder("agent-2", {})).toBe(false);
    expect(landsUncheckedInFolder("agent-on-a-repo", { unchecked: true })).toBe(false);
    await landRunInFolder("agent-2");
  });

  it("has nothing to land for a run on a real repo", async () => {
    expect(await landRunInFolder("agent-on-a-repo")).toBe("");
  });
});
