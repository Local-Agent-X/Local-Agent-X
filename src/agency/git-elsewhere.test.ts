import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { gitElsewhere } from "./git-elsewhere.js";

// What git itself does with each layout, counted at a pipe, is in
// tool-execution/other-computer-content.test.ts. Here: what the reading makes of a
// repository's files. No case names a place that is looked for.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-git-elsewhere-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0, repo = "";
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf-8" });
const config = (text: string): string | null => { appendFileSync(join(repo, ".git/config"), text); return gitElsewhere(repo, ["status"]); };
beforeEach(() => { repo = join(root, `r${++n}`); mkdirSync(repo); git("init", "-q"); });

describe("a repository whose files name only this computer", () => {
  it("is let through with what git writes in its config", () => {
    writeFileSync(join(repo, "a.txt"), "a"); git("add", "-A"); git("commit", "-qm", "a");
    git("remote", "add", "origin", "//nas/repos/a.git"); git("config", "remote.pushDefault", "//nas/repos/b.git");
    git("config", "branch.main.description", 'two\nlines "quoted" # and ; marks'); git("config", "core.excludesFile", "C:\\Users\\a b\\.ignore");
    git("config", "http.https://x.example/.extraHeader", "a\tb"); git("config", "includeIf.gitdir:~/work/.path", "~/.gitconfig-work");
    git("config", "url.https://x.example/.insteadOf", "//short/"); git("config", "alias.l", "!git log \\\n --oneline");
    expect(gitElsewhere(repo, ["status"])).toBeNull();
  });

  it("is let through with comments, values cut by a comment, and keys without a value", () => {
    expect(config('# a \\\n; b "\n[core] # c\n\tbare\n\tpager = "less # x" ; y\n[a.b]\n\tc=d\r\n\n')).toBeNull();
  });

  it("is let through beside an ordinary nested repository, and an ordinary folder is", () => {
    const inner = join(repo, "in/ner");
    mkdirSync(inner, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: inner });
    writeFileSync(join(repo, "HEAD"), "ref: refs/heads/main\n");
    expect(gitElsewhere(repo, ["status"])).toBeNull();
    expect(gitElsewhere(root, ["status"])).toBeNull();
  });
});

describe("a config line that cannot be read with certainty", () => {
  it.each([
    ["a value on two lines", "[a]\n\tb = c \\\n d\n"], ["two on a line", "[a] b = c\n"], ["two sections on a line", "[a] [b]\n"],
    ["a bracket in a subsection", '[a "]"]\n'], ["an escape in a subsection", '[a "\\x"]\n'], ["an open quote", '[a]\n\tb = "c\n'],
    ["an unknown escape", "[a]\n\tb = \\q\n"], ["a control character", "[a]\n\tb = c\u0001\n"], ["no key", "= a\n"],
    ["a folder only git works out", "[include]\n\tpath = %(prefix)/a\n"], ["another user's folder", "[include]\n\tpath = ~other/a\n"],
  ])("stops the run and says so: %s", (_name, text) => {
    expect(config(text)).toMatch(/cannot be read with certainty/);
  });

  it("does so in an included config, a worktree's, and an escaped alternates entry", () => {
    writeFileSync(join(repo, ".git/more"), "[a] b = c\n");
    expect(config("[include]\n\tpath = more\n")).toMatch(/more cannot be read with certainty/);
    repo = join(root, `r${++n}`); mkdirSync(repo); git("init", "-q");
    writeFileSync(join(repo, ".git/config.worktree"), "[a] b = c\n");
    expect(gitElsewhere(repo, ["log"])).toMatch(/config\.worktree cannot be read/);
    rmSync(join(repo, ".git/config.worktree"));
    writeFileSync(join(repo, ".git/objects/info/alternates"), '"a\\057b"\n');
    expect(gitElsewhere(repo, ["log"])).toMatch(/alternates cannot be read/);
  });
});

describe.runIf(process.platform === "win32")("a place on another computer", () => {
  const FAR = "is not on this computer";
  it.each([
    ["a setting that takes a path", "[core]\n\texcludesFile = //nas/x\n"], ["one marked optional", "[core]\n\texcludesFile = :(optional)//nas/x\n"],
    ["one in quotes and escapes", '[core]\n\tworktree = "\\\\\\\\nas\\\\x"\n'], ["a conditional include", '[includeIf "onbranch:x"]\n\tpath = \\\\??\\\\UNC\\\\nas\\\\x\n'],
  ])("is found in %s", (_name, text) => { expect(config(text)).toContain(FAR); });

  it("is found in a nested repository when the command reads the working tree, and in a worktree that is removed", () => {
    mkdirSync(join(repo, "a/b"), { recursive: true });
    writeFileSync(join(repo, "a/b/.git"), "gitdir: //nas/x\n");
    for (const sub of ["status", "add", "stash"]) expect(gitElsewhere(repo, ["-c", "a=b", sub])).toContain(FAR);
    expect(gitElsewhere(repo, ["log"])).toBeNull();
    mkdirSync(join(repo, "c"));
    execFileSync("git", ["init", "-q"], { cwd: join(repo, "c") });
    appendFileSync(join(repo, "c/.git/config"), "[include]\n\tpath = //nas/y\n");
    rmSync(join(repo, "a/b/.git"));
    expect(gitElsewhere(repo, ["diff"])).toContain("//nas/y");
    writeFileSync(join(repo, "a/b/.git"), "gitdir: //nas/x\n");
    expect(gitElsewhere(repo, ["worktree", "remove", "--force", "a/b"])).toContain(FAR);
    expect(gitElsewhere(root, ["-C", join(repo, "a/b"), "log"])).toContain(FAR);
  });

  it("is found past a .git folder git does not take for one", () => {
    config("[include]\n\tpath = //nas/x\n");
    const inner = join(repo, "in");
    for (const folder of ["objects", "refs"]) mkdirSync(join(inner, ".git", folder), { recursive: true });
    writeFileSync(join(inner, ".git/HEAD"), "nothing git reads");
    expect(gitElsewhere(inner, ["log"])).toContain(FAR);
  });
});
