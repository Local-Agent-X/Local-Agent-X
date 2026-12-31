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

describe("ordinary work", () => {
  it("is let through with what git writes in its config", () => {
    writeFileSync(join(repo, "a.txt"), "a"); git("add", "-A"); git("commit", "-qm", "a");
    git("remote", "add", "origin", "//nas/repos/a.git"); git("config", "remote.pushDefault", "//nas/repos/b.git");
    git("config", "branch.main.description", 'two\nlines "quoted" # and ; marks'); git("config", "core.excludesFile", "C:\\Users\\a b\\.ignore");
    git("config", "http.https://x.example/.extraHeader", "a\tb"); git("config", "includeIf.gitdir:~/work/.path", "~/.gitconfig-work");
    git("config", "url.https://x.example/.insteadOf", "//short/"); git("config", "alias.l", "!git log \\\n --oneline");
    git("config", "safe.directory", "//nas/repos/a");
    expect(gitElsewhere(repo, ["status"])).toBeNull();
  });

  it.each([
    ["a value on two lines", "[a]\n\tb = c \\\n d = //nas/x\n"], ["a value on two lines that quotes a #", '[a]\n\tb = "c # \\\n d = //nas/x"\n'], ["one after an escaped quote", '[a]\n\tb = \\"c \\\n d = //nas/x\n'], ["a value on three lines", "[a]\n\tb = c \\\n d \\\n e = //nas/x\n"], ["an odd section", '[remote "a\\\\]"]\n\turl = //nas/x\n'],
    ["an open quote", '[a]\n\tb = "c\n'], ["an unknown escape", "[a]\n\tb = \\q\n"], ["a control character", "[a]\n\tb = c\u0001\n"], ["no key", "= a\n"], ["no section's", "what\n"],
    ["git's own folder", "[include]\n\tpath = %(prefix)/a\n"], ["another user's folder", "[include]\n\tpath = ~other/a\n"],
  ])("is never stopped over a config line that is not plain: %s", (_name, text) => {
    expect(config(text)).toBeNull();
  });

  it("is let through in an ordinary folder and in one beside nested repositories", () => {
    mkdirSync(join(repo, "in/ner"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: join(repo, "in/ner") });
    for (const at of [repo, root]) expect(gitElsewhere(at, ["status"])).toBeNull();
  });
});

describe.runIf(process.platform === "win32")("a place on another computer", () => {
  it.each([
    ["a setting that takes a path", "[core]\n\texcludesFile = //nas/x\n", "//nas/x"], ["one marked optional", "[core]\n\texcludesFile = :(optional)//nas/x\n", "//nas/x"],
    ["one after git's own prefix", "[core]\n\tattributesFile = %(prefix)///nas/x\n", "//nas/x"], ["the refs' place", "[extensions]\n\trefStorage = files:////nas/x\n", "//nas/x"],
    ["one in quotes and escapes", '[core]\n\tworktree = "\\\\\\\\nas\\\\x" ; y\n', "\\\\nas\\x"], ["one after its section", "[core] worktree = //nas/x\n", "//nas/x"],
    ["one after a comment that ends in a backslash", "[core]\n\tpager = less # x \\\n\tworktree = //nas/x\n", "//nas/x"], ["one after a ; comment with a quote in it", '[core]\n\tpager = "a # b" ; " \\\n\tworktree = //nas/x\n', "//nas/x"],
    ["one after a section's comment", "[core] # x \\\n\tworktree = //nas/x\n", "//nas/x"], ["one after a comment on a carried line", "[core]\n\tpager = a \\\n b # x \\\n\tworktree = //nas/x\n", "//nas/x"],
    ["one after a line that is skipped", "[a]\n\tb = c \\\n d\n[core]\n\tworktree = //nas/x\n", "//nas/x"],
    ["a conditional include", '[includeIf "onbranch:x"]\n\tpath = \\\\??\\\\UNC\\\\nas\\\\x\n', "\\??\\UNC\\nas\\x"],
  ])("is found in %s", (_name, text, place) => { expect(config(text)).toBe(place); });

  it("is found in a worktree's record for a worktree command, and in a worktree that is removed", () => {
    mkdirSync(join(repo, "wt"));
    writeFileSync(join(repo, "wt/.git"), "gitdir: //nas/x\n");
    expect(gitElsewhere(repo, ["log"])).toBeNull();
    expect(gitElsewhere(repo, ["-c", "a=b", "worktree", "remove", "--force", "wt"])).toBe("//nas/x");
    expect(gitElsewhere(root, ["-C", join(repo, "wt"), "log"])).toBe("//nas/x");
    mkdirSync(join(repo, ".git/worktrees/w"), { recursive: true });
    writeFileSync(join(repo, ".git/worktrees/w/gitdir"), "//nas/w/.git\n");
    expect(gitElsewhere(repo, ["worktree", "list"])).toBe("//nas/w/.git");
    expect(gitElsewhere(repo, ["log"])).toBeNull();
  });

  it("is found past a .git folder git does not take for one", () => {
    config("[include]\n\tpath = //nas/x\n");
    const inner = join(repo, "in");
    for (const folder of ["objects", "refs"]) mkdirSync(join(inner, ".git", folder), { recursive: true });
    writeFileSync(join(inner, ".git/HEAD"), "nothing git reads");
    expect(gitElsewhere(inner, ["log"])).toBe("//nas/x");
  });
});
