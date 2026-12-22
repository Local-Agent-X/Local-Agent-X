// A message to a finished worker was refused ("spawn a fresh worker"), so a
// follow-up started over and lost what the worker had read and ruled out
// (worker parity, gap 35). A Claude Code worker goes on in the same conversation.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const kept = vi.hoisted(() => new Map<string, unknown[]>());
vi.mock("./invoke.js", () => ({
  takeRunTranscript: (runId: string) => { const m = kept.get(runId); kept.delete(runId); return m; },
}));

import { _resetFollowUpsForTest, followUpFinishedWorker, isFollowableWorker, rememberWorkerRun } from "./worker-follow-up.js";
import type { InvokeOpts, RunRef } from "./types.js";

const started: { kind: string; task: string; opts: InvokeOpts }[] = [];
const start = (kind: string, task: string, opts: InvokeOpts) => { started.push({ kind, task, opts }); return { runId: "run-2" } as RunRef; };
const dirs: string[] = [];
afterEach(() => { _resetFollowUpsForTest(); kept.clear(); started.length = 0; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("a message to a finished worker", () => {
  it("goes on with the same worker: its kind, its folder and its whole conversation, the message its next turn", async () => {
    const transcript = [{ role: "user", content: "find the bug" }, { role: "assistant", content: "It is in api.ts." }];
    rememberWorkerRun("run-1", "research", { parentSessionId: "chat-1", workDir: undefined, priorMessages: [{ role: "user", content: "older" }] as never });
    kept.set("run-1", transcript);
    const followed = await followUpFinishedWorker("run-1", "Now check the tests too.", undefined, start as never);
    expect(followed).toEqual({ ref: { runId: "run-2" } });
    expect(started[0]).toMatchObject({ kind: "research", task: "Now check the tests too.", opts: { parentSessionId: "chat-1", priorMessages: transcript } });
    expect(isFollowableWorker("run-1")).toBe(false);
  });

  it("a code worker whose branch was kept goes on from that branch", async () => {
    const repo = mkdtempSync(join(tmpdir(), "lax-follow-up-"));
    dirs.push(repo);
    const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, stdio: "ignore" });
    g("init", "-q"); writeFileSync(join(repo, "a.txt"), "x"); g("add", "."); g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i");
    g("branch", "agent/run-c");
    rememberWorkerRun("run-c", "code", { workDir: repo });
    kept.set("run-c", [{ role: "user", content: "fix it" }]);
    await followUpFinishedWorker("run-c", "go on", undefined, start as never);
    expect(started[0].opts.continueBranch).toBe("agent/run-c");
  });

  it("a follow-up that may not start now is refused before the conversation is taken, so it is still there later", async () => {
    rememberWorkerRun("run-p", "code", { parentSessionId: "planning-chat", workDir: "C:/proj" });
    kept.set("run-p", [{ role: "user", content: "build it" }]);
    const refusal = (kind: string) => (kind === "code" ? "Plan mode is on" : null);
    expect(await followUpFinishedWorker("run-p", "go on", undefined, start as never, refusal)).toEqual({ refused: "Plan mode is on" });
    expect(started).toEqual([]);
    expect(isFollowableWorker("run-p")).toBe(true);
    expect(kept.has("run-p")).toBe(true);
  });

  it("is refused, with why, once its conversation is no longer kept; a run not of a worker kind is left to the old rule", async () => {
    rememberWorkerRun("run-old", "read-only", {});
    expect(await followUpFinishedWorker("run-old", "more", undefined, start as never)).toMatchObject({ refused: expect.stringContaining("no longer kept") });
    expect(await followUpFinishedWorker("run-named-agent", "more", undefined, start as never)).toBeNull();
    expect(started).toEqual([]);
  });
});
