import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeGitBaselineFailure, ensureGitBaseline } from "./git-helpers.js";
import { runCaged } from "../tools/caged-spawn.js";

vi.mock("../tools/caged-spawn.js", () => ({ runCaged: vi.fn() }));
vi.mock("../sandbox/index.js", () => ({
  awaitSandboxProof: async () => {},
  getSandboxMode: () => "guarded",
}));

const headError = "error: cannot lock ref 'HEAD': unable to create directory for .git/HEAD";
const initFailure = `git init failed: ${headError}`;
const possibleCauses = "git created .git but could not write .git/HEAD: this process could not create files in the project folder. Possible causes: folder permissions for the account git ran as, or Windows Controlled Folder Access blocking git.exe.";

describe("Git baseline failure diagnosis", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lax-git-diagnosis-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("explains the observed init failure when .git is a directory without HEAD", () => {
    mkdirSync(join(dir, ".git"));
    expect(describeGitBaselineFailure(dir, true, initFailure)).toBe(
      `Windows sandbox account: yes (guarded mode).\n.git is a directory without HEAD.\n${possibleCauses}`,
    );
    expect(describeGitBaselineFailure(dir, true, "git add -A failed: unrelated error")).toBe(
      "Windows sandbox account: yes (guarded mode).\n.git is a directory without HEAD.",
    );
  });

  it("reports a missing .git", () => {
    expect(describeGitBaselineFailure(dir, false, initFailure)).toBe("Windows sandbox account: no.\n.git is missing.");
  });

  it("reports a .git file, as used by linked worktrees", () => {
    writeFileSync(join(dir, ".git"), "gitdir: elsewhere\n");
    expect(describeGitBaselineFailure(dir, false, initFailure)).toBe("Windows sandbox account: no.\n.git is a file.");
  });

  it("reports a .git directory with HEAD", () => {
    mkdirSync(join(dir, ".git"));
    writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(describeGitBaselineFailure(dir, false, initFailure)).toBe("Windows sandbox account: no.\n.git is a directory with HEAD.");
  });

  it("appends the diagnosis and stops on a failed init", async () => {
    const failed = { kind: "exit", code: 1, signal: null, stdout: "", stderr: "", durationMs: 1, sandboxMode: "guarded" } as const;
    vi.mocked(runCaged).mockResolvedValueOnce(failed).mockImplementationOnce(async () => {
      mkdirSync(join(dir, ".git", "refs", "heads"), { recursive: true });
      return { ...failed, stderr: `hint: Using 'master' as the name for the initial branch\n${headError}` };
    });

    const account = process.platform === "win32" ? "yes (guarded mode)" : "no";
    await expect(ensureGitBaseline(dir)).rejects.toThrow(
      `${initFailure}\nWindows sandbox account: ${account}.\n.git is a directory without HEAD.\n${possibleCauses}`,
    );
    expect(runCaged).toHaveBeenCalledTimes(2);
  });
});
