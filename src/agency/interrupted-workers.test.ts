import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";

const pushed = vi.hoisted(() => [] as { agent: { id: string; parentSessionId?: string; runSessionId?: string }; status: string; result: string }[]);
vi.mock("./handler-completion.js", () => ({
  pushCompletionToParent: (agent: { id: string }, status: string, result: string) => { pushed.push({ agent, status, result }); },
}));

const opRows = vi.hoisted(() => new Map<string, { role: string; content: unknown }[]>());
vi.mock("../canonical-loop/index.js", () => ({
  readOpMessages: (opId: string) => opRows.get(opId) ?? [],
}));

import { followInterruptedWorkers, interruptedAgentId, interruptedWorkerOf, type InterruptedWorker } from "./interrupted-workers.js";
import { activeWorktrees, pendingRecoveredWorktrees } from "./worktree-core.js";
import { reconcileWorktreeBase, registerWorktreeOwnership } from "./worktree-recovery.js";
import { setAsideFoldersDeleted } from "./worktree-set-aside.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { turnCameFromPhone } from "../session/turn-starter.js";

const worker: InterruptedWorker = { opId: "op_1", sessionId: "agent-field-agent-9-mxlmcu0f", parentSessionId: "chat-1", task: "Fix the guard" };

describe("a worker the app was running when it stopped", () => {
  beforeEach(() => { pushed.length = 0; });

  it("is a chat's agent_spawn op whose runtime names the chat", () => {
    const op = {
      id: "op_1", type: "agent_spawn", task: "Fix the guard",
      runtimeDescriptor: { kind: "delegated-op", adapter: "provider-exact", sessionId: "agent-field-agent-9-mxlmcu0f", parentSessionId: "chat-1" },
    } as unknown as Op;
    expect(interruptedWorkerOf(op)).toEqual(worker);
    expect(interruptedWorkerOf({ ...op, type: "chat_turn" } as Op)).toBeNull();
    expect(interruptedWorkerOf({ ...op, runtimeDescriptor: { ...op.runtimeDescriptor, parentSessionId: undefined } } as unknown as Op)).toBeNull();
    expect(interruptedAgentId("agent-op-op_7")).toBeNull();
  });

  it("tells the chat that started it, once, where its work is and how to carry it on", async () => {
    const enders: ((state: string) => void)[] = [];
    const stops = vi.fn();
    followInterruptedWorkers([worker], { onEnd: (_opId, ended) => { enders.push(ended); return stops; } });
    expect(pushed).toEqual([]);
    enders[0]("failed");
    enders[0]("failed");
    expect(stops).toHaveBeenCalledTimes(1);
    // Keeping the worktree's work waits on git, so the chat hears a tick later.
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0].agent).toMatchObject({ id: "field-agent-9-mxlmcu0f", parentSessionId: "chat-1", runSessionId: "agent-field-agent-9-mxlmcu0f" });
    expect(pushed[0].status).toBe("failed");
    expect(pushed[0].result).toContain("interrupted when Local Agent X stopped");
    expect(pushed[0].result).toContain('continue_branch "agent/field-agent-9-mxlmcu0f"');
  });

  it("an op that already ended when it was looked at is told about at once", async () => {
    const stop = vi.fn();
    followInterruptedWorkers([worker], { onEnd: (_opId, ended) => { ended("succeeded"); return stop; } });
    expect(stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0].status).toBe("succeeded");
    expect(pushed[0].result).toContain("and finished");
  });

  it("the turn its end starts is the phone's when the work it belongs to came from there", () => {
    for (const fromPhone of [true, false]) {
      const opId = `op_worker_${fromPhone}`, parentSessionId = `chat-of-${opId}`;
      writeOp({ id: `${opId}_turn`, type: "chat_turn", ...(fromPhone ? { fromPhone } : {}) } as Op);
      writeOp({ id: opId, type: "agent_spawn", parentOpId: `${opId}_turn` } as Op);
      followInterruptedWorkers([{ ...worker, opId, parentSessionId }], { onEnd: () => () => {} });
      expect(turnCameFromPhone(parentSessionId)).toBe(fromPhone);
    }
  });

  // Its report was lost: the chat heard only where the branch was.
  it("carries the worker's own last report to its chat", async () => {
    opRows.set("op_1", [
      { role: "assistant", content: { text: "Looking at the guard." } },
      { role: "tool", content: { text: "ok" } },
      { role: "assistant", content: { text: "Fixed the guard in guard.ts; npm test passes (42)." } },
      { role: "assistant", content: { text: "" } },
    ]);
    followInterruptedWorkers([worker], { onEnd: (_opId, ended) => { ended("succeeded"); return () => {}; } });
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0].result).toContain("Its report:\nFixed the guard in guard.ts; npm test passes (42).");
    opRows.clear();
  });
});

// The chat is told the work is committed on the branch, and a continue_branch
// worker starts from that branch: what the resumed worker left uncommitted has
// to be there. Real git, in a repository of the test's own.
describe("a resumed worker that left uncommitted edits in its recovered worktree", () => {
  const agentId = "field-agent-9-mxlmcu0f";
  const branch = `agent/${agentId}`;
  let root = "";
  let repo = "";
  let base = "";
  let wtPath = "";

  function git(cwd: string, args: string[]): string {
    const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
    return execFileSync("git", args, {
      cwd, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_SYSTEM: nullDevice },
    }).trim();
  }

  // What the stopped app leaves: the worker's branch checked out in its
  // worktree, the ownership record, and edits nobody committed.
  beforeEach(() => {
    pushed.length = 0;
    root = mkdtempSync(join(tmpdir(), "lax-interrupted-worker-"));
    repo = join(root, "repo");
    base = join(root, "worktrees");
    wtPath = join(base, agentId);
    git(root, ["init", "-q", repo]);
    git(repo, ["config", "user.email", "worker@test.invalid"]);
    git(repo, ["config", "user.name", "Worker Test"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    writeFileSync(join(repo, "guard.ts"), "old guard\n");
    git(repo, ["add", "guard.ts"]);
    git(repo, ["commit", "-qm", "base"]);
    git(repo, ["branch", "-M", "main"]);
    git(repo, ["worktree", "add", "-q", "-b", branch, wtPath, "main"]);
    registerWorktreeOwnership(agentId, { path: wtPath, branch, baseBranch: "main", repoRoot: repo, mergedSuccessfully: false });
    writeFileSync(join(wtPath, "guard.ts"), "fixed guard\n");
    writeFileSync(join(wtPath, "guard-notes.md"), "why the guard failed\n");
  });

  afterEach(async () => {
    activeWorktrees.clear();
    pendingRecoveredWorktrees.clear();
    await setAsideFoldersDeleted();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function resumedWorkerEnds(): Promise<string> {
    followInterruptedWorkers([worker], { onEnd: (_opId, ended) => { ended("succeeded"); return () => {}; } });
    await vi.waitFor(() => expect(pushed).toHaveLength(1), { timeout: 20_000 });
    return pushed[0].result;
  }

  it("has them committed on its branch by the time its chat is told so", async () => {
    const mainBefore = git(repo, ["rev-parse", "main"]);
    // The start after the stop: the process that owned the worktree is gone.
    await reconcileWorktreeBase(base, () => false);
    expect(pendingRecoveredWorktrees.has(agentId)).toBe(true);

    const told = await resumedWorkerEnds();

    expect(told).toContain(`Its work is committed on branch ${branch}, not merged.`);
    expect(git(repo, ["rev-list", "--count", `main..${branch}`])).toBe("1");
    expect(git(repo, ["show", `${branch}:guard.ts`])).toBe("fixed guard");
    expect(git(repo, ["show", `${branch}:guard-notes.md`])).toBe("why the guard failed");
    expect(git(repo, ["rev-parse", "main"])).toBe(mainBefore);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
    // The folder goes, the branch stays, and its slot is free again.
    expect(existsSync(wtPath)).toBe(false);
    expect(activeWorktrees.has(agentId)).toBe(false);
  }, 30_000);

  it("is not said to be committed, and nothing is, when no worktree of its was recovered", async () => {
    const refsBefore = git(repo, ["for-each-ref"]);

    const told = await resumedWorkerEnds();

    expect(told).not.toContain("Its work is committed");
    expect(told).toContain(`is on branch ${branch} or in its worktree, not merged.`);
    expect(git(repo, ["for-each-ref"])).toBe(refsBefore);
    expect(readFileSync(join(wtPath, "guard.ts"), "utf-8")).toBe("fixed guard\n");
    expect(existsSync(join(wtPath, "guard-notes.md"))).toBe(true);
  }, 30_000);
});
