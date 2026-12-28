// A commit by a chat on a model whose profile asks for it is read by a
// fresh-context reviewer before it is made (commit-review-gate.ts): held once
// on a red or amber finding, never on a review that could not run.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCallContext } from "./context.js";
import { getApprovalManager } from "../approval-manager.js";
import { ownerYes } from "./owner-yes.test-helper.js";
import { USER_HINTS } from "../types.js";
import { _resetCommitReviewForTests, attachCommitReviewNote, commitReviewPhase, type CommitReviewDeps } from "./commit-review-gate.js";
import type { ChangeSet } from "../publish-review/change-set-types.js";
import type { PublishReviewRequest, PublishReviewRun, ReviewFinding } from "../canonical-loop/public/publish-review.js";

const GUARDED = "qwen3.6:27b";
const STRONG = "claude-opus-5-6";

type Ended = { result?: { content: string; status?: string; metadata?: { layer?: string; recovery?: string } }; allowed?: boolean };

function call(command: string, over: Partial<ToolCallContext> = {}): ToolCallContext & Ended {
  return {
    tc: { id: "t1", name: "bash", arguments: "{}" }, args: { command, _cwd: "/work/repo" },
    sessionId: "chat-1", operationId: "op-chat", callContext: "local", msgs: [], ...over,
  } as unknown as ToolCallContext & Ended;
}

const CHANGE: ChangeSet = {
  parts: [{
    kind: "commit", label: "git commit", repoRoot: "/work/repo", baseLabel: "HEAD (the last commit)", commits: [], commitsTruncated: false,
    files: [{ status: "M", path: "vercel.json" }], fileDiffs: [{ path: "vercel.json", text: "+policy" }], diffTruncated: false,
    includesWorkingTree: true, identity: "commit|/work/repo|abc|d1|",
  }],
  unknown: [],
  fingerprint: "f".repeat(64),
};
const NOTHING: ChangeSet = { parts: [{ ...CHANGE.parts[0], files: [], fileDiffs: [] }], unknown: [], fingerprint: "e".repeat(64) };

const finding = (severity: ReviewFinding["severity"]): ReviewFinding => ({
  severity, location: "vercel.json:12", problem: "the policy has no media rule", why: "audio from storage is blocked", fix: "add media-src",
});

function deps(run: PublishReviewRun, model = GUARDED, change: ChangeSet = CHANGE) {
  const runReview = vi.fn(async (_req: PublishReviewRequest) => run);
  const given: CommitReviewDeps = {
    computeChangeSet: async () => change, runReview, summarize: () => "1 file", modelOf: () => model,
  };
  return { given, runReview };
}
const verdict = (v: "RED" | "AMBER" | "GREEN", findings: ReviewFinding[]): PublishReviewRun => ({ opId: "op-review", parsed: { ok: true, verdict: v, findings } });

beforeEach(() => _resetCommitReviewForTests());

describe("commitReviewPhase", () => {
  it.each(["red", "amber"] as const)("holds the commit on a %s finding and hands the findings back", async (severity) => {
    const { given, runReview } = deps(verdict(severity === "red" ? "RED" : "AMBER", [finding(severity)]));
    const ctx = call("cd site && git add -A && git commit -m 'security headers'");
    const outcome = await commitReviewPhase(ctx, given);
    expect(outcome.kind).toBe("halt");
    expect(ctx.allowed).toBe(false);
    expect(ctx.result?.status).toBe("blocked");
    expect(ctx.result?.content).toContain("NOT RUN YET");
    expect(ctx.result?.content).toContain("vercel.json:12: the policy has no media rule");
    expect(ctx.result?.content).toContain("commit again: that commit runs without another review");
    expect((ctx.result?.metadata as { userHint?: string } | undefined)?.userHint).toBe(USER_HINTS.commitReview);
    expect(runReview).toHaveBeenCalledTimes(1);
    expect(runReview.mock.calls[0][0]).toMatchObject({ sessionId: "chat-1", parentOpId: "op-chat", changeSet: CHANGE });
  });

  it("hands back what holds the commit to fix, and the minor notes apart, for the user", async () => {
    const minor: ReviewFinding = { severity: "yellow", location: "vercel.json:11", problem: "images may load from any host", why: "a wider policy than needed", fix: "allow one host" };
    const { given } = deps(verdict("AMBER", [finding("amber"), minor]));
    const ctx = call("git commit -m x");
    await commitReviewPhase(ctx, given);
    const text = ctx.result?.content ?? "";
    const fix = text.indexOf("Fix the findings above that are real");
    const notes = text.indexOf("Minor notes from the review, which hold nothing. Pass them on to the user and change nothing for them unless the user asks:");
    expect(text.indexOf("- [amber] vercel.json:12")).toBeLessThan(fix);
    expect(fix).toBeLessThan(notes);
    expect(notes).toBeLessThan(text.indexOf("- [yellow] vercel.json:11: images may load from any host"));
  });

  it("never holds a commit the user approved from their inbox: the chat that would fix it is over", async () => {
    const { given, runReview } = deps(verdict("RED", [finding("red")]));
    const ctx = call("git commit -m x");
    const yes = ownerYes(["profile"], ctx.tc.id);
    getApprovalManager().callGrants.grant("chat-1", "bash", ctx.args, yes);
    try { expect((await commitReviewPhase(ctx, given)).kind).toBe("continue"); } finally { getApprovalManager().callGrants.revoke(yes.id); }
    expect(runReview).not.toHaveBeenCalled();
    expect((await commitReviewPhase(ctx, given)).kind).toBe("halt");
  });

  it("lets the next commit of the same request run with no second review", async () => {
    const { given, runReview } = deps(verdict("RED", [finding("red")]));
    await commitReviewPhase(call("git commit -am x"), given);
    const again = call("git commit -am 'fixed'");
    expect((await commitReviewPhase(again, given)).kind).toBe("continue");
    expect(again.result).toBeUndefined();
    expect(runReview).toHaveBeenCalledTimes(1);
  });

  it("reviews the commit of a later request again", async () => {
    const { given, runReview } = deps(verdict("RED", [finding("red")]));
    await commitReviewPhase(call("git commit -am x"), given);
    expect((await commitReviewPhase(call("git commit -am y", { operationId: "op-chat-2" }), given)).kind).toBe("halt");
    expect(runReview).toHaveBeenCalledTimes(2);
  });

  it("runs a commit whose review held nothing back, with the review as a note on its result", async () => {
    const { given } = deps(verdict("GREEN", [finding("yellow")]));
    const ctx = call("git commit -m x");
    expect((await commitReviewPhase(ctx, given)).kind).toBe("continue");
    expect(ctx.commitReviewNote).toContain("[commit review: GREEN");
    expect(ctx.commitReviewNote).toContain("change nothing for them unless the user asks:\n- [yellow] vercel.json:12");
    Object.assign(ctx, { result: { content: "[main abc1234] x", status: "ok" } });
    attachCommitReviewNote(ctx);
    expect(ctx.result?.content).toContain("[commit review: GREEN");
    expect(ctx.result?.content).toContain("[main abc1234] x");
  });

  it("never holds a commit on a review that produced no verdict", async () => {
    const { given } = deps({ opId: "op-review", parsed: { ok: false, reason: "the review did not finish within 4 minutes" } });
    const ctx = call("git commit -m x");
    expect((await commitReviewPhase(ctx, given)).kind).toBe("continue");
    expect(ctx.result).toBeUndefined();
    expect(ctx.commitReviewNote).toBeUndefined();
  });

  it("is off on a strong model", async () => {
    const { given, runReview } = deps(verdict("RED", [finding("red")]), STRONG);
    expect((await commitReviewPhase(call("git commit -m x"), given)).kind).toBe("continue");
    expect(runReview).not.toHaveBeenCalled();
  });

  it("does not take a request with no model on record for a guarded one", async () => {
    const { given, runReview } = deps(verdict("RED", [finding("red")]), "");
    expect((await commitReviewPhase(call("git commit -m x"), given)).kind).toBe("continue");
    expect(runReview).not.toHaveBeenCalled();
  });

  it.each(["delegated", "cron", "api"] as const)("leaves a %s call's commit to its own review", async (callContext) => {
    const { given, runReview } = deps(verdict("RED", [finding("red")]));
    expect((await commitReviewPhase(call("git commit -m x", { callContext } as never), given)).kind).toBe("continue");
    expect(runReview).not.toHaveBeenCalled();
  });

  it("leaves a call that also publishes to the publish review, which reads the commit with it", async () => {
    const { given, runReview } = deps(verdict("RED", [finding("red")]));
    expect((await commitReviewPhase(call("git commit -am x && git push"), given)).kind).toBe("continue");
    expect(runReview).not.toHaveBeenCalled();
  });

  it.each(["git status", "git commit --dry-run", "echo git commit", "git log --grep commit"])("does nothing for %s", async (command) => {
    const { given, runReview } = deps(verdict("RED", [finding("red")]));
    expect((await commitReviewPhase(call(command), given)).kind).toBe("continue");
    expect(runReview).not.toHaveBeenCalled();
  });

  it("a commit with nothing in it is not the request's review: the next one is still read", async () => {
    const empty = deps(verdict("RED", [finding("red")]), GUARDED, NOTHING);
    expect((await commitReviewPhase(call("git commit -m x"), empty.given)).kind).toBe("continue");
    expect(empty.runReview).not.toHaveBeenCalled();
    const real = deps(verdict("RED", [finding("red")]));
    expect((await commitReviewPhase(call("git commit -m y"), real.given)).kind).toBe("halt");
  });

  it("a turn stopped during the review does not run the commit", async () => {
    const stop = new AbortController();
    const { given } = deps(verdict("GREEN", []));
    given.runReview = async () => { stop.abort(); return verdict("GREEN", []); };
    const ctx = call("git commit -m x", { signal: stop.signal });
    expect((await commitReviewPhase(ctx, given)).kind).toBe("halt");
    expect(ctx.result?.content).toContain("the turn was stopped");
  });
});
