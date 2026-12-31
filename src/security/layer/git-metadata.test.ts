import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateFileAccess } from "./file-access.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-git-meta-"))), ws = join(root, "workspace");
const put = (name: string, text = "x"): void => { mkdirSync(dirname(join(ws, name)), { recursive: true }); writeFileSync(join(ws, name), text); };
beforeAll(() => {
  for (const name of ["app/.git/HEAD", "app/.git/objects/x", "app/.git/refs/x", "app/a.txt", "bare/HEAD", "bare/objects/x", "bare/refs/x", "headed/HEAD", "parts/objects/x", "parts/refs/x", "two/HEAD", "two/objects/x"]) put(name);
  put("linked/.git", "gitdir: ../bare");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const says = (action: string, name: string): string => {
  const decision = evaluateFileAccess(ws, "workspace", () => false, action, join(ws, name));
  return decision.allowed ? "allowed" : decision.reason;
};
const REFUSED = "Blocked: matches sensitive path pattern git-repository-metadata";

describe("a write that changes what git takes for a repository", () => {
  it.each([
    "app/.git/commondir", "app/.git/HEAD", "app/.git/objects/info/alternates", "app/.git/worktrees/w/gitdir",
    "app/.git/modules/m/config", "app/sub/.git", "linked/.git", "new/.git/commondir",
    "bare/config", "bare/commondir", "bare/HEAD", "bare/objects/info/alternates",
    "headed/commondir", "parts/HEAD", "two/refs/heads/main",
  ])("is refused as .git/config is: %s", (name) => {
    expect(says("write", name)).toBe(REFUSED);
    expect(says("edit", name)).toBe(REFUSED);
  });

  it("leaves .git/config the refusal it had", () => {
    for (const name of ["app/.git/config", "app/.git/config.worktree"]) expect(says("write", name)).toBe("Blocked: matches sensitive path pattern [/\\\\]\\.git[/\\\\]config");
  });

  it.runIf(process.platform === "win32")("is refused under another spelling", () => {
    for (const name of ["app/.GIT/CommonDir", "app/.git./commondir", "app/sub/.git::$DATA"]) expect(says("write", name), name).not.toBe("allowed");
  });

  it.each(["app/.git/info/exclude", "app/config", "app/config/HEAD", "app/objects/a.ts", "app/refs/a.ts", "headed/config", "headed/a.txt", "app/.gitignore", "app/.gitmodules", "bare/description", "HEAD"])("lets ordinary work through: %s", (name) => {
    expect(says("write", name)).toBe("allowed");
  });

  it("leaves reads and deletes as they were", () => {
    for (const name of ["app/.git/HEAD", "linked/.git", "bare/HEAD"]) for (const action of ["read", "delete_file"]) expect(says(action, name), name).toBe("allowed");
    for (const action of ["read", "delete_file"]) expect(says(action, "app/.git/config")).toContain("sensitive path pattern");
  });
});
