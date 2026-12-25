/**
 * The one reader of git's changed-file lists: every name exactly as it is on
 * disk, whatever git's line form would have quoted, trimmed or folded into a
 * rename. Real git on a repository this file makes in a temp folder.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { committedFiles, movedSinceHead, uncommittedFiles } from "./changed-files.js";

const ODD = ["with space.ts", "\u00e9t\u00e9.ts", "line\u2028separator.ts", "it's.ts", " leading blank.ts"];

let repo = "";
const g = (...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
};
const put = (file: string, text: string): void => {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
};
const names = async (): Promise<string[]> => (await uncommittedFiles(repo)).map((f) => f.path).sort();

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "lax-changed-files-"));
  g("init", "-q", "-b", "main");
  g("config", "core.autocrlf", "false");
  for (const file of ["a.ts", "b.ts", "kept/moved.ts", ...ODD]) put(file, `// ${file}\n`);
  g("add", "-A");
  g("commit", "-q", "-m", "base");
});
afterEach(() => { rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

describe("uncommittedFiles", () => {
  it("is empty for a clean tree", async () => {
    expect(await uncommittedFiles(repo)).toEqual([]);
  });

  it("names a lone unstaged edit whole, first letter included", async () => {
    put("a.ts", "changed\n");
    expect(await uncommittedFiles(repo)).toEqual([{ status: " M", path: "a.ts" }]);
  });

  it.each(ODD)("names %j as it is on disk", async (file) => {
    put(file, "changed\n");
    expect(await names()).toEqual([file]);
  });

  it("lists every file of a new folder, not the folder", async () => {
    put("made/x.ts", "x\n");
    put("made/deep/y.ts", "y\n");
    expect(await names()).toEqual(["made/deep/y.ts", "made/x.ts"]);
  });

  it("gives a moved file as both its names, staged or not", async () => {
    renameSync(join(repo, "kept/moved.ts"), join(repo, "moved.ts"));
    expect(await names()).toEqual(["kept/moved.ts", "moved.ts"]);
    g("add", "-A");
    expect(await names()).toEqual(["kept/moved.ts", "moved.ts"]);
  });

  it("rejects where git cannot answer, so no gate reads that as no change", async () => {
    await expect(uncommittedFiles(join(repo, ".git"))).rejects.toThrow();
  });
});

describe("committedFiles", () => {
  it("gives a moved file as both its names, and odd names as they are", async () => {
    renameSync(join(repo, "kept/moved.ts"), join(repo, "moved.ts"));
    for (const file of ODD) put(file, "changed\n");
    g("add", "-A");
    g("commit", "-q", "-m", "change");
    expect((await committedFiles(repo, "HEAD~1...HEAD")).sort()).toEqual([...ODD, "kept/moved.ts", "moved.ts"].sort());
  });
});

describe("movedSinceHead", () => {
  it("names where a file came from in HEAD, through two moves made in different ways", async () => {
    g("mv", "b.ts", "mid.ts");
    renameSync(join(repo, "mid.ts"), join(repo, "\u00e9nd.ts"));
    put("new.ts", "nothing like any other file here\n".repeat(5));
    expect([...await movedSinceHead(repo)]).toEqual([["\u00e9nd.ts", "b.ts"]]);
  });
});
