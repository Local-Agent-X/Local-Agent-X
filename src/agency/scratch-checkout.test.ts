// The agent's scratch checkouts (scratch-checkout.ts, the `scratch_checkout` tool):
// made in the app's own worktree folder, owned by the chat, passed over by the
// boot sweeps while in use, and removed only when that loses nothing.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../inbox/producers.js", () => ({ inboxWorktreeKept: () => true }));

const { _resetScratchCheckoutsForTest, createScratchCheckout, removeScratchCheckout, scratchCheckoutsOf, wireScratchCheckoutAccess } = await import("./scratch-checkout.js");
const { checkoutIsInUse, WORKTREE_BASE } = await import("./worktree-core.js");
const { judgeUnownedWorktree } = await import("./worktree-unowned.js");
const { scratchCheckoutTool } = await import("./scratch-checkout-tool.js");

const roots: string[] = [];

function run(cwd: string, args: string[]): string {
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  return execFileSync("git", args, {
    cwd, encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_SYSTEM: nullDevice },
  }).trim();
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "lax-scratch-"));
  roots.push(root);
  const dir = join(root, "repo");
  mkdirSync(dir);
  run(dir, ["init", "-q"]);
  run(dir, ["config", "user.email", "scratch@test.invalid"]);
  run(dir, ["config", "user.name", "Scratch Test"]);
  writeFileSync(join(dir, "a.txt"), "a\n");
  run(dir, ["add", "a.txt"]);
  run(dir, ["commit", "-q", "-m", "a"]);
  run(dir, ["branch", "-M", "main"]);
  return dir;
}

afterEach(async () => {
  for (const c of scratchCheckoutsOf("s1")) await removeScratchCheckout("s1", c.path).catch(() => undefined);
  _resetScratchCheckoutsForTest();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("a scratch checkout", () => {
  it("is made detached in the app's worktree folder, granted to its chat, and passed over by the sweep", async () => {
    const dir = repo();
    const granted: string[] = [];
    wireScratchCheckoutAccess({ addAllowedPath: (p, s) => { granted.push(`${s}:${p}`); }, removeAllowedPath: () => undefined });

    const made = createScratchCheckout({ sessionId: "s1", repoDir: dir, ref: "main" });

    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(made.checkout.path.startsWith(WORKTREE_BASE)).toBe(true);
    expect(made.checkout.branch).toBeNull();
    expect(run(made.checkout.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
    expect(granted).toEqual([`s1:${made.checkout.path}`]);
    expect(checkoutIsInUse(made.checkout.path)).toBe(true);
    expect((await judgeUnownedWorktree(made.checkout.path, false)).reason).toBe("this process is using it");
    expect(existsSync(made.checkout.path)).toBe(true);
  });

  it("can be cut on a new branch, and refuses a branch that already exists", () => {
    const dir = repo();
    const made = createScratchCheckout({ sessionId: "s1", repoDir: dir, branch: "try/one" });
    expect(made.ok && run(made.checkout.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("try/one");
    const again = createScratchCheckout({ sessionId: "s1", repoDir: dir, branch: "try/one" });
    expect(again).toEqual({ ok: false, error: expect.stringContaining("already exists") });
  });

  it("refuses a ref that names no commit", () => {
    const made = createScratchCheckout({ sessionId: "s1", repoDir: repo(), ref: "no-such-ref" });
    expect(made).toEqual({ ok: false, error: expect.stringContaining("names no commit") });
  });

  it("is not removed while that would lose work, and is once the work is on a branch", async () => {
    const dir = repo();
    const made = createScratchCheckout({ sessionId: "s1", repoDir: dir });
    if (!made.ok) throw new Error(made.error);
    const wt = made.checkout.path;
    writeFileSync(join(wt, "b.txt"), "b\n");

    expect(await removeScratchCheckout("s1", wt)).toEqual({ ok: false, error: expect.stringContaining("uncommitted changes") });
    run(wt, ["add", "b.txt"]);
    run(wt, ["commit", "-q", "-m", "b"]);
    expect(await removeScratchCheckout("s1", wt)).toEqual({ ok: false, error: expect.stringContaining("no branch holds") });

    run(wt, ["switch", "-q", "-c", "keep/b"]);
    expect(await removeScratchCheckout("s1", wt)).toEqual({ ok: true });
    expect(existsSync(wt)).toBe(false);
    expect(checkoutIsInUse(wt)).toBe(false);
    expect(run(dir, ["log", "-1", "--format=%s", "keep/b"])).toBe("b");
    expect(scratchCheckoutsOf("s1")).toEqual([]);
  });

  it("is removed only by the chat that made it", async () => {
    const made = createScratchCheckout({ sessionId: "s1", repoDir: repo() });
    if (!made.ok) throw new Error(made.error);
    expect(await removeScratchCheckout("s2", made.checkout.path)).toEqual({ ok: false, error: expect.stringContaining("not a checkout this chat made") });
    expect(existsSync(made.checkout.path)).toBe(true);
  });
});

describe("the scratch_checkout tool", () => {
  it("creates, lists and removes through its actions", async () => {
    const dir = repo();
    const created = await scratchCheckoutTool.execute({ action: "create", repo: dir, install: false, _sessionId: "s1" });
    expect(created.isError).toBeFalsy();
    const [checkout] = scratchCheckoutsOf("s1");
    expect(created.content).toContain(checkout.path.replace(/\\/g, "/"));
    expect((await scratchCheckoutTool.execute({ action: "list", _sessionId: "s1" })).content).toContain("detached");
    const removed = await scratchCheckoutTool.execute({ action: "remove", path: checkout.path, _sessionId: "s1" });
    expect(removed.isError).toBeFalsy();
    expect((await scratchCheckoutTool.execute({ action: "list", _sessionId: "s1" })).content).toBe("This chat has no checkouts.");
  });
});
