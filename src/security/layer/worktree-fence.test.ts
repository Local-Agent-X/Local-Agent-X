// The worktree fence: a session working in a git worktree reads the repository
// it was cut from but changes files only in its worktree. Each case is a way
// the 2026-10-25 audit found to write into the parent checkout.
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAN_CREATE_DIRECTORY_LINK } from "../../symlink-capabilities.test-helper.js";
import { fenceCallRefusal, fenceShellRefusal, fenceWriteRefusal, type WorktreeFence } from "./worktree-fence.js";

const BASE = realpathSync(mkdtempSync(join(tmpdir(), "lax-fence-")));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));
const repo = join(BASE, "repo");
const wt = join(BASE, "worktrees", "agent-1");
const elsewhere = join(BASE, "elsewhere");
for (const d of [join(repo, "src"), join(wt, "src"), join(wt, "sub"), elsewhere]) mkdirSync(d, { recursive: true });
const fence: WorktreeFence = { worktree: wt, repoRoot: repo };
const q = (p: string) => JSON.stringify(p);

describe("worktree fence — file tools", () => {
  it("refuses a write into the parent repo and names the same path in the worktree", () => {
    const refused = fenceWriteRefusal(fence, join(repo, "src", "a.ts"));
    expect(refused?.allowed).toBe(false);
    expect(refused?.reason).toContain(join(wt, "src", "a.ts"));
  });

  it("lets a write into the worktree or anywhere outside the repo through", () => {
    expect(fenceWriteRefusal(fence, join(wt, "src", "a.ts"))).toBeNull();
    expect(fenceWriteRefusal(fence, join(elsewhere, "out.txt"))).toBeNull();
  });

  it("a worktree nested inside the repo is still the agent's", () => {
    const nested: WorktreeFence = { worktree: join(repo, ".worktrees", "a"), repoRoot: repo };
    expect(fenceWriteRefusal(nested, join(repo, ".worktrees", "a", "x.ts"))).toBeNull();
    expect(fenceWriteRefusal(nested, join(repo, "x.ts"))).not.toBeNull();
  });

  it.skipIf(!CAN_CREATE_DIRECTORY_LINK)("a link inside the worktree that points into the repo is the repo", () => {
    const link = join(wt, "linked");
    symlinkSync(join(repo, "src"), link, "junction");
    expect(fenceWriteRefusal(fence, join(link, "a.ts"))).not.toBeNull();
  });

  it("judges a call by its row: a read of the repo passes, a write is refused", () => {
    expect(fenceCallRefusal(fence, "read", { path: join(repo, "src", "a.ts") }, BASE, "s")).toBeNull();
    expect(fenceCallRefusal(fence, "write", { path: join(repo, "src", "a.ts"), content: "x" }, BASE, "s")).not.toBeNull();
  });
});

// A files-only fence: a reviewer's scratch folder inside the project it
// reviews. Its file tools write only there; its shell runs as unfenced so it
// can run the project's tests from the root.
describe("worktree fence — files only", () => {
  const probes = join(wt, ".skeptic");
  const filesOnly: WorktreeFence = { worktree: probes, repoRoot: wt, filesOnly: true };

  it("refuses a file-tool write anywhere in the project outside the scratch folder, without a path to write instead", () => {
    const refused = fenceCallRefusal(filesOnly, "write", { path: join(wt, "src", "a.ts"), content: "x" }, BASE, "s");
    expect(refused?.allowed).toBe(false);
    expect(refused?.reason).toContain("write files only in");
    expect(refused?.reason).not.toContain("instead");
    expect(fenceCallRefusal(filesOnly, "write", { path: join(probes, "probe.test.ts"), content: "x" }, BASE, "s")).toBeNull();
  });

  it("does not fence the shell: a test run from the project root goes through", () => {
    expect(fenceCallRefusal(filesOnly, "bash", { command: `cd ${q(wt)} && npx jest .skeptic/probe.test.ts` }, BASE, "s")).toBeNull();
    expect(fenceCallRefusal(fence, "bash", { command: `cd ${q(repo)} && npm test` }, BASE, "s")).not.toBeNull();
  });

  it("survives the trip to a worker process, and a malformed flag is refused", async () => {
    const { restoreSecurityFences } = await import("./runtime-state.js");
    const got: WorktreeFence[] = [];
    restoreSecurityFences([{ sessionId: "s", ...filesOnly }], () => {}, (_s, f) => got.push(f));
    expect(got).toEqual([filesOnly]);
    expect(() => restoreSecurityFences([{ sessionId: "s", ...filesOnly, filesOnly: "yes" as never }], () => {}, () => {})).toThrow();
  });
});

describe("worktree fence — shell", () => {
  const refused = (command: string, base = wt) => fenceShellRefusal(fence, command, base) !== null;

  it("refuses a command that can write after cd into the repo, with && or ;", () => {
    expect(refused(`cd ${q(repo)} && git commit -am wip`)).toBe(true);
    expect(refused(`cd ${q(repo)}; npm install`)).toBe(true);
    expect(refused(`cd ${q(repo)} && make`)).toBe(true);
  });

  it("refuses git -C at the repo for a command that changes it, allows one that reads", () => {
    expect(refused(`git -C ${q(repo)} commit -am wip`)).toBe(true);
    expect(refused(`git -C ${q(repo)} checkout -b x`)).toBe(true);
    expect(refused(`git -C ${q(repo)} log --oneline -5`)).toBe(false);
    expect(refused(`git -C ${q(repo)} status`)).toBe(false);
  });

  it("lets the agent read the repo from inside it", () => {
    expect(refused(`cd ${q(repo)} && ls -la && grep -rn foo src && git diff HEAD~1 && cat README.md`)).toBe(false);
    expect(refused(`cd ${q(repo)} && find . -name "*.ts"`)).toBe(false);
    expect(refused(`cd ${q(repo)} && find . -name "*.tmp" -delete`)).toBe(true);
  });

  it("reads the read-only modes' answer: sed and awk that print pass, the ones that write do not", () => {
    expect(refused(`cd ${q(repo)} && sed -n 1,20p src/a.ts && awk '{print $1}' list.txt`)).toBe(false);
    expect(refused(`cd ${q(repo)} && sed -i 's/a/b/' src/a.ts`)).toBe(true);
    expect(refused(`cd ${q(repo)} && awk '{ system("rm x") }' list.txt`)).toBe(true);
    expect(refused(`git -C ${q(repo)} -c core.pager=less log`)).toBe(true);
  });

  it("refuses a redirect or a destination into the repo from anywhere", () => {
    expect(refused(`echo hi > ${q(join(repo, "f.txt"))}`)).toBe(true);
    expect(refused(`cd ${q(repo)} && cat README.md > notes.txt`)).toBe(true);
    expect(refused(`cp out.txt ${q(join(repo, "out.txt"))}`)).toBe(true);
    expect(refused(`node build.js --out=${join(repo, "dist")}`)).toBe(true);
  });

  it("lets a copy FROM the repo into the worktree, and a redirect to /dev/null, through", () => {
    expect(refused(`cp ${q(join(repo, "README.md"))} ./README.md`)).toBe(false);
    expect(refused(`cd ${q(repo)} && git log > /dev/null`)).toBe(false);
  });

  it("works in the worktree as before, including `cd sub; cmd`", () => {
    expect(refused("npm test && git commit -am wip")).toBe(false);
    expect(refused("cd sub; npm test")).toBe(false);
    expect(refused(`cd ${q(elsewhere)} && make`)).toBe(false);
  });

  it("refuses a command that can write after a cd it cannot place, not one that only reads", () => {
    expect(refused("cd $REPO && make")).toBe(true);
    expect(refused("cd ~/project && npm install")).toBe(true);
    expect(refused("cd $REPO && ls")).toBe(false);
  });

  // A folder held in a name assigned one literal on the line is that folder,
  // so it is judged by where it is, not refused as a cd nothing can place.
  it("places a cd to a name the line assigns one literal", () => {
    const slashed = (p: string) => p.replace(/\\/g, "/");
    expect(refused(`T="${slashed(elsewhere)}"; cd "$T" && npx vitest run a.test.ts`)).toBe(false);
    const inRepo = fenceShellRefusal(fence, `R="${slashed(repo)}"; cd "$R" && npm install`, wt);
    expect(inRepo?.reason).toContain("would run in");
    expect(refused(`T="${slashed(elsewhere)}"; T=$OTHER; cd "$T" && make`)).toBe(true);
  });

  // Scan campaign, 2026-12-24: a worker's `cd /c/<tree>/apps/mobile && npx
  // vitest run …` was refused as a cd nothing could place, the worker reported
  // blocked, and the orchestrator finished the fix by hand.
  describe.runIf(process.platform === "win32")("Git Bash's /c/ spelling of a drive", () => {
    const msys = (p: string) => `/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, "/")}`;
    const inGitBash = (command: string) => fenceShellRefusal(fence, command, wt, true);

    it("runs a test in a tree outside the repo, however the folder is spelled", () => {
      expect(inGitBash(`cd ${msys(elsewhere)} && npx vitest run a.test.ts 2>&1 | tail -40`)).toBeNull();
      expect(inGitBash(`cd ${q(msys(elsewhere))} && git commit -am fix`)).toBeNull();
      expect(inGitBash(`git -C ${msys(elsewhere)} commit -am fix`)).toBeNull();
    });

    it("refuses the same command in the repo, naming the worktree", () => {
      const refusal = inGitBash(`cd ${msys(repo)} && npm install`);
      expect(refusal?.reason).toContain("would run in");
      expect(refusal?.reason).toContain(wt);
      expect(inGitBash(`git -C ${msys(repo)} commit -am wip`)).not.toBeNull();
    });

    it("refuses a write into the repo spelled that way, which read as written landed outside it", () => {
      expect(inGitBash(`cp out.txt ${msys(join(repo, "out.txt"))}`)).not.toBeNull();
      expect(inGitBash(`echo hi > ${msys(join(repo, "f.txt"))}`)).not.toBeNull();
      expect(inGitBash(`node build.js --out=${msys(join(repo, "dist"))}`)).not.toBeNull();
      expect(inGitBash(`cp ${msys(join(repo, "README.md"))} ./README.md`)).toBeNull();
    });

    it("keeps it a cd nothing can place under PowerShell, where it names another folder", () => {
      expect(fenceShellRefusal(fence, `cd ${msys(elsewhere)} && make`, wt, false)).not.toBeNull();
      expect(fenceShellRefusal(fence, `cd ${msys(elsewhere)} && ls`, wt, false)).toBeNull();
    });
  });

  it("sees into a nested shell body", () => {
    expect(refused(`bash -c "cd ${repo.replace(/\\/g, "/")} && rm -rf build"`)).toBe(true);
  });

  it("a process started with its folder in the repo is refused; one in the worktree is not", () => {
    expect(fenceCallRefusal(fence, "process_start", { command: "npm run dev", cwd: repo }, BASE, "s")).not.toBeNull();
    expect(fenceCallRefusal(fence, "process_start", { command: "npm run dev", cwd: wt }, BASE, "s")).toBeNull();
  });
});
