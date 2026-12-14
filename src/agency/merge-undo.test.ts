/**
 * Undo and redo of a code worker's merge (docs/proposals/harness-worker-kinds.md,
 * decision 2): a new commit each time, never a reset; refused when later work
 * changed the same files or a checkout has edits to them.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dataDir } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return { dataDir: mkdtempSync(join(tmpdir(), "lax-merge-undo-data-")) };
});
vi.mock("../lax-data-dir.js", async (orig) => ({ ...(await orig<object>()), getLaxDir: () => dataDir }));

import { readMergeRecord, recordWorkerMerge, mergeState } from "./merge-ledger.js";
import { previewMergeStep, runMergeStep } from "./merge-undo.js";
import { cleanupWorktree, createWorktree, mergeWorktree } from "./worktree-lifecycle.js";

let repo: string;
const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const put = (file: string, text: string) => writeFileSync(join(repo, file), text);
const commit = (msg: string) => { g("add", "-A"); g("commit", "-q", "-m", msg); return g("rev-parse", "HEAD"); };
const read = (file: string) => readFileSync(join(repo, file), "utf8");

/** main with a.txt and b.txt, then a worker's merge that changes a.txt and adds c.txt. */
function mergedRepo(): void {
  repo = mkdtempSync(join(tmpdir(), "lax-merge-undo-"));
  g("init", "-q", "-b", "main");
  g("config", "user.name", "t"); g("config", "user.email", "t@t"); g("config", "core.autocrlf", "false");
  put("a.txt", "a1\n"); put("b.txt", "b1\n");
  const before = commit("base");
  put("a.txt", "a2\n"); put("c.txt", "c\n");
  const after = commit("Agent w1: automated changes");
  recordWorkerMerge("w1", { repoRoot: repo, baseBranch: "main", branch: "agent/w1", before, after }, "add the scoreboard");
}

beforeEach(mergedRepo);
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("undoing a worker's merge", () => {
  it("names what it takes out, then puts the files back with a new commit, and redo brings them back", () => {
    const preview = previewMergeStep("w1")!;
    expect(preview.action).toBe("undo");
    expect(preview.blocked).toBeUndefined();
    expect(preview.text).toMatch(/Undo takes out "add the scoreboard": 2 files merged into main .*a\.txt, c\.txt.*You can redo it/);

    const tipBefore = g("rev-parse", "HEAD");
    runMergeStep("w1", "undo");
    expect(read("a.txt")).toBe("a1\n");
    expect(existsSync(join(repo, "c.txt"))).toBe(false);
    expect(read("b.txt")).toBe("b1\n");
    expect(g("rev-parse", "HEAD~1")).toBe(tipBefore); // a new commit on top: nothing was reset
    expect(g("status", "--porcelain")).toBe("");
    expect(mergeState(readMergeRecord("w1")!)).toBe("undone");

    expect(previewMergeStep("w1")!.action).toBe("redo");
    runMergeStep("w1", "redo");
    expect(read("a.txt")).toBe("a2\n");
    expect(read("c.txt")).toBe("c\n");
    expect(g("rev-list", "--count", "HEAD")).toBe("4");
    expect(mergeState(readMergeRecord("w1")!)).toBe("merged");
  });

  it("keeps later work on other files", () => {
    put("d.txt", "later\n"); commit("later, elsewhere");
    runMergeStep("w1", "undo");
    expect(read("d.txt")).toBe("later\n");
    expect(read("a.txt")).toBe("a1\n");
  });

  it("refuses when later work changed the same files, naming it, and changes nothing", () => {
    put("a.txt", "a3\n"); const later = commit("builds on the scoreboard");
    const preview = previewMergeStep("w1")!;
    expect(preview.blocked).toMatch(/later work changed the same files.*builds on the scoreboard/);
    expect(() => runMergeStep("w1", "undo")).toThrow(/Cannot undo: later work/);
    expect(g("rev-parse", "HEAD")).toBe(later);
  });

  it("refuses while the checkout has uncommitted edits to those files", () => {
    put("a.txt", "editing\n");
    expect(previewMergeStep("w1")!.blocked).toMatch(/uncommitted edits to: a\.txt/);
    expect(read("a.txt")).toBe("editing\n");
  });

  it("moves the base branch without a checkout when another branch is checked out", () => {
    g("checkout", "-q", "-b", "elsewhere");
    runMergeStep("w1", "undo");
    expect(g("show", "main:a.txt")).toBe("a1");
    expect(read("a.txt")).toBe("a2\n"); // the checkout on the other branch is untouched
  });

  it("refuses the opposite step once the merge has moved on", () => {
    runMergeStep("w1", "undo");
    expect(() => runMergeStep("w1", "undo")).toThrow(/already undone/);
  });
});

describe("a worker's real merge", () => {
  it("lands with what it needs to be undone, and undoes to the base it merged onto", async () => {
    const base = g("rev-parse", "HEAD");
    const id = `mu-${Math.random().toString(36).slice(2, 8)}`;
    const wt = (await createWorktree(id, repo))!;
    writeFileSync(join(wt.path, "b.txt"), "b2\n");
    const result = await mergeWorktree(id);
    await cleanupWorktree(id);
    expect(result.merged).toBe(true);
    expect(result.landed).toMatchObject({ repoRoot: expect.any(String), baseBranch: "main", branch: `agent/${id}`, before: base });
    recordWorkerMerge(id, result.landed!, "edit b");
    expect(readMergeRecord(id)!.files).toEqual(["b.txt"]);
    expect(read("b.txt")).toBe("b2\n");
    runMergeStep(id, "undo");
    expect(read("b.txt")).toBe("b1\n");
    expect(read("a.txt")).toBe("a2\n"); // the earlier merge is not this one's to take out
  });
});
