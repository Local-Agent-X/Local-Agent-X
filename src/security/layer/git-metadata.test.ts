import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bulkReplaceTool, editTool } from "../../tools/edit-tools.js";
import { writeTool } from "../../tools/read-write-tools.js";
import { evaluateFileAccess } from "./file-access.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-git-meta-"))), ws = join(root, "workspace");
const put = (name: string, text = "x"): void => { mkdirSync(dirname(join(ws, name)), { recursive: true }); writeFileSync(join(ws, name), text); };
const text = (name: string): string => readFileSync(join(ws, name), "utf-8");
beforeAll(() => {
  for (const name of ["app/.git/HEAD", "app/.git/objects/x", "app/.git/refs/x", "app/src/head/a.ts", "app/src/objects/a.ts", "app/src/refs/a.ts", "docs/git/HEAD", "docs/git/objects/x"]) put(name);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const says = (action: string, name: string): string => {
  const decision = evaluateFileAccess(ws, "workspace", () => false, action, join(ws, name));
  return decision.allowed ? "allowed" : decision.reason;
};

describe("a file in a .git folder that names another place", () => {
  it.each(["app/.git/commondir", "app/.git/gitdir", "app/.git/objects/info/alternates", "app/.git/worktrees/w/gitdir", "app/.git/worktrees/w/commondir", "app/.git/modules/a/objects/info/alternates"])("is not written or edited: %s", (name) => {
    for (const action of ["write", "edit"]) expect(says(action, name)).toBe(`Blocked: ${name.split("/").pop()} in a .git folder tells git where the repository's other parts are, so it is not edited by hand here.`);
    for (const action of ["read", "delete_file"]) expect(says(action, name)).toBe("allowed");
  });

  it.each(["app/.git/modules/a/b/config", "app/.git/worktrees/w/config.worktree"])("is not written or edited when it holds a submodule's or worktree's settings: %s", (name) => {
    for (const action of ["write", "edit"]) expect(says(action, name)).toBe(`Blocked: ${name.split("/").pop()} in a .git folder holds a repository's git settings, so it is not edited by hand here. Change a setting with git config.`);
    for (const action of ["read", "delete_file"]) expect(says(action, name)).toBe("allowed");
  });

  it("leaves .git/config the refusal it had", () => {
    for (const action of ["read", "write", "edit"]) expect(says(action, "app/.git/config")).toBe("Blocked: matches sensitive path pattern [/\\\\]\\.git[/\\\\]config");
  });

  it.runIf(process.platform === "win32")("is known under another spelling", () => {
    for (const name of ["app/.GIT/CommonDir", "app/.git./commondir", "app/.git/commondir.", "app/.git/commondir::$DATA"]) expect(says("write", name), name).toContain("Blocked: ");
  });

  it.each(["app/.git/HEAD", "app/.git/info/exclude", "app/.git/logs/refs/heads/commondir", "app/.git", "app/config", "app/commondir", "app/src/refs/useRef.ts", "app/src/head/index.ts", "docs/git/refs/heads/main", "docs/git/config", "HEAD", "app/.gitmodules"])("is not mistaken for ordinary work: %s", (name) => {
    expect(says("write", name)).toBe("allowed");
  });

  it("is passed over by bulk_replace, also when its root is the .git folder", async () => {
    put("bulk/.git/commondir", "here"); put("bulk/.git/description", "here");
    const result = await bulkReplaceTool.execute({ path: join(ws, "bulk/.git"), old_string: "here", new_string: "there" });
    expect([text("bulk/.git/commondir"), text("bulk/.git/description")]).toEqual(["here", "there"]);
    expect(JSON.stringify(result)).toContain("commondir (git's own file)");
    const own = join(ws, "bulk/.git/commondir"), none = await bulkReplaceTool.execute({ path: own, old_string: "here", new_string: "there" });
    expect(none.content).toBe(`Nothing under ${own} was searched: skipped commondir (git's own file). Nothing written.`);
    const some = await bulkReplaceTool.execute({ path: join(ws, "bulk/.git"), old_string: "absent", new_string: "there" });
    expect(some.content).toBe(`old_string not found in the 1 file(s) searched under ${join(ws, "bulk/.git")}. Not searched: commondir (git's own file). Nothing written.`);
  });
});

describe("a .git file", () => {
  it("is written and edited when it names a folder here", async () => {
    mkdirSync(join(ws, "wt"), { recursive: true });
    for (const content of ["gitdir: ../app/.git/worktrees/wt\n", `gitdir: ${ws}/app/.git\n`]) {
      expect((await writeTool.execute({ path: join(ws, "wt/.git"), content })).isError, content).toBeFalsy();
      expect(text("wt/.git")).toBe(content);
    }
  });

  it.runIf(process.platform === "win32")("is not, by any file tool, when it would name one on another computer", async () => {
    const refused = "Not written: a .git file can't send git to a folder on another computer, and //nas/x is on one.";
    for (const name of ["new/.git", "new/.GIT.", "new/.git::$DATA"]) expect((await writeTool.execute({ path: join(ws, name), content: "gitdir: //nas/x\n" })).content, name).toBe(refused);
    expect(existsSync(join(ws, "new/.git"))).toBe(false);
    put("wt/.git", "gitdir: here\n");
    expect((await editTool.execute({ path: join(ws, "wt/.git"), old_string: "here", new_string: "//nas/x" })).content).toBe(refused);
    expect(String((await bulkReplaceTool.execute({ path: join(ws, "wt/.git"), old_string: "here", new_string: "//nas/x" })).content)).toContain(`FAILED 1:\n.git: ${refused}`);
    expect(text("wt/.git")).toBe("gitdir: here\n");
  });
});
