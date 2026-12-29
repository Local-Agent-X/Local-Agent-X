/**
 * Review of a code worker's branch before it merges
 * (docs/proposals/harness-worker-kinds.md, decision 3), on a real repository
 * with the reviewing model stood in for.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dataDir, testGate } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  type Verdict = { merge: true; note: string } | { merge: false; branch: string; reason: string; unchecked?: true; noTests?: true } | null;
  return { dataDir: mkdtempSync(join(tmpdir(), "lax-merge-review-data-")), testGate: { verdict: null as Verdict, calls: 0 } };
});
// The test gate has its own tests (merge-gate.test.ts); here it only answers.
vi.mock("./merge-gate.js", () => ({ gateCodeMerge: async () => { testGate.calls++; return testGate.verdict; } }));
vi.mock("../lax-data-dir.js", async (orig) => ({ ...(await orig<object>()), getLaxDir: () => dataDir }));
vi.mock("../providers/resolve-regression-audit-provider.js", () => ({ resolveRegressionAuditProvider: async () => null }));

import { ASKS_PER_PART, checkCodeMerge, diffReviewParts, keptRunOutcome, reviewWorkerBranch, REVIEW_SEND_BACKS } from "./merge-review.js";
import { AUDIT_EVIDENCE_LIMIT } from "../classifiers/regression-audit.js";
import { createWorktree, cleanupWorktree } from "./worktree-lifecycle.js";

type Audit = NonNullable<Parameters<typeof reviewWorkerBranch>[1]["audit"]>;
const noConsumers = async () => "";

describe("diffReviewParts", () => {
  const file = (name: string, hunks: string[]) =>
    `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n${hunks.join("")}`;
  const hunk = (n: number, lines: number) =>
    `@@ -${n},1 +${n},${lines} @@\n${Array.from({ length: lines }, (_, i) => `+line ${n}-${i}\n`).join("")}`;

  it("keeps small files together in one part", () => {
    const diff = file("a.ts", [hunk(1, 2)]) + file("b.ts", [hunk(1, 2)]);
    expect(diffReviewParts(diff, 10_000)).toEqual([diff]);
  });

  it("splits a file too big for one part by hunk, each part carrying the file's header, and loses no line", () => {
    const diff = file("big.ts", [hunk(1, 60), hunk(200, 60), hunk(400, 60)]);
    const parts = diffReviewParts(diff, 1_500);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.startsWith("diff --git a/big.ts b/big.ts")).toBe(true);
      expect(p.length).toBeLessThanOrEqual(1_500);
    }
    const added = (t: string) => t.split("\n").filter(l => l.startsWith("+line"));
    expect(parts.flatMap(added)).toEqual(added(diff));
  });
});

describe("reviewWorkerBranch on a real repository", () => {
  let repo: string;
  const g = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
  const agents: string[] = [];

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "lax-mr-repo-"));
    g(["init", "-q"]); g(["config", "user.email", "t@t"]); g(["config", "user.name", "t"]);
    writeFileSync(join(repo, "value.ts"), "export const value = 1;\n");
    g(["add", "-A"]); g(["commit", "-qm", "base"]); g(["branch", "-M", "main"]);
  });
  afterEach(async () => {
    for (const id of agents.splice(0)) await cleanupWorktree(id);
    rmSync(repo, { recursive: true, force: true });
  });

  async function worker(edit?: (wt: string) => void): Promise<{ id: string; path: string }> {
    const id = `mr-${Math.random().toString(36).slice(2, 8)}`;
    agents.push(id);
    const wt = (await createWorktree(id, repo))!;
    edit?.(wt.path);
    return { id, path: wt.path };
  }

  it("merges a change the review finds nothing in, having read the worker's uncommitted edit", async () => {
    const { id } = await worker(wt => writeFileSync(join(wt, "value.ts"), "export const value = 2;\n"));
    const seen: string[] = [];
    const tasks: (string | undefined)[] = [];
    const audit: Audit = async ({ evidence, task }) => { seen.push(evidence); tasks.push(task); return []; };
    const sendBack = vi.fn(async () => {});
    const v = await reviewWorkerBranch(id, { sendBack, audit, findConsumers: noConsumers, task: "Set value to 2" });
    expect(tasks).toEqual(["Set value to 2"]);
    expect(v).toMatchObject({ merge: true });
    expect(v?.merge && v.note).toMatch(/no findings/);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("+export const value = 2;");
    expect(sendBack).not.toHaveBeenCalled();
  });

  it("sends findings back to the worker and merges once its fix reviews clean", async () => {
    const { id, path } = await worker(wt => writeFileSync(join(wt, "value.ts"), "export const value = -1;\n"));
    const audit: Audit = async ({ evidence }) => (evidence.includes("value = -1") ? ["value went negative"] : []);
    const messages: string[] = [];
    const sendBack = async (message: string) => {
      messages.push(message);
      writeFileSync(join(path, "value.ts"), "export const value = 3;\n");
    };
    const v = await reviewWorkerBranch(id, { sendBack, audit, findConsumers: noConsumers });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("1. value went negative");
    expect(v).toMatchObject({ merge: true });
    expect(v?.merge && v.note).toMatch(/after 1 round of fixes: no findings/);
  });

  it(`keeps the branch with the findings when they are still there after ${REVIEW_SEND_BACKS} rounds`, async () => {
    const { id } = await worker(wt => writeFileSync(join(wt, "value.ts"), "export const value = -1;\n"));
    const sendBack = vi.fn(async () => {});
    const v = await reviewWorkerBranch(id, { sendBack, audit: async () => ["value went negative"], findConsumers: noConsumers });
    expect(sendBack).toHaveBeenCalledTimes(REVIEW_SEND_BACKS);
    expect(v).toMatchObject({ merge: false, branch: `agent/${id}` });
    expect(v?.merge === false && v.reason).toMatch(/still found 1 problem.*value went negative/);
  });

  it(`keeps the branch when the reviewer gives no answer ${ASKS_PER_PART} times: nothing checked the change`, async () => {
    const { id } = await worker(wt => writeFileSync(join(wt, "value.ts"), "export const value = 2;\n"));
    const audit = vi.fn<Audit>(async () => null);
    const v = await reviewWorkerBranch(id, { sendBack: async () => {}, audit, findConsumers: noConsumers, askAgainAfterMs: 0 });
    expect(audit).toHaveBeenCalledTimes(ASKS_PER_PART);
    expect(v).toMatchObject({ merge: false, unchecked: true });
    expect(v?.merge === false && v.reason).toMatch(new RegExp(`could not run .*asked ${ASKS_PER_PART} times`));
  });

  it("asks a part with no answer again, after a wait, and reviews the change on the answer it gets", async () => {
    const { id } = await worker(wt => writeFileSync(join(wt, "value.ts"), "export const value = 2;\n"));
    const asked: number[] = [];
    const audit = vi.fn<Audit>(async () => { asked.push(Date.now()); return asked.length === 1 ? null : []; });
    const v = await reviewWorkerBranch(id, { sendBack: async () => {}, audit, findConsumers: noConsumers, askAgainAfterMs: 50 });
    expect(audit).toHaveBeenCalledTimes(2);
    expect(asked[1] - asked[0]).toBeGreaterThanOrEqual(45);
    expect(v).toMatchObject({ merge: true });
  });

  it("gives each part more time than the in-turn gate's 45 seconds", async () => {
    const { id } = await worker(wt => writeFileSync(join(wt, "value.ts"), "export const value = 2;\n"));
    const audit = vi.fn<Audit>(async () => []);
    await reviewWorkerBranch(id, { sendBack: async () => {}, audit, findConsumers: noConsumers });
    expect(audit.mock.calls[0][0].timeoutMs).toBeGreaterThan(45_000);
  });

  it("does not ask again once the run is stopped while it waits", async () => {
    const { id } = await worker(wt => writeFileSync(join(wt, "value.ts"), "export const value = 2;\n"));
    const controller = new AbortController();
    const audit = vi.fn<Audit>(async () => { setTimeout(() => controller.abort(), 10); return null; });
    const started = Date.now();
    const v = await reviewWorkerBranch(id, { sendBack: async () => {}, audit, findConsumers: noConsumers, signal: controller.signal, askAgainAfterMs: 60_000 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(v).toMatchObject({ merge: false, unchecked: true });
  });

  it("keeps a change too large to review in full without calling the reviewer", async () => {
    const huge = Array.from({ length: 40_000 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const { id } = await worker(wt => writeFileSync(join(wt, "huge.ts"), huge));
    const audit = vi.fn<Audit>(async () => []);
    const v = await reviewWorkerBranch(id, { sendBack: async () => {}, audit, findConsumers: noConsumers });
    expect(v).toMatchObject({ merge: false });
    expect(v?.merge === false && v.reason).toMatch(/too large to review/);
    expect(v && "unchecked" in v).toBe(false); // its size is the branch's own doing
    expect(audit).not.toHaveBeenCalled();
  });

  it("skips a file the base branch marks generated, says so, and ignores a mark the worker added", async () => {
    writeFileSync(join(repo, ".gitattributes"), "notices.json linguist-generated\n");
    g(["add", "-A"]); g(["commit", "-qm", "mark generated"]);
    const huge = JSON.stringify(Array.from({ length: 40_000 }, (_, i) => ({ name: `pkg-${i}`, license: "MIT" })));
    const { id } = await worker(wt => {
      writeFileSync(join(wt, "notices.json"), huge);
      writeFileSync(join(wt, "value.ts"), "export const value = 2;\n");
      // The worker marking its own code generated does not take it out of review.
      writeFileSync(join(wt, ".gitattributes"), "notices.json linguist-generated\nvalue.ts linguist-generated\n");
    });
    const seen: string[] = [];
    const audit: Audit = async ({ evidence }) => { seen.push(evidence); return []; };
    const v = await reviewWorkerBranch(id, { sendBack: async () => {}, audit, findConsumers: noConsumers });
    expect(v).toMatchObject({ merge: true });
    expect(v?.merge && v.note).toMatch(/Not read: 1 file \.gitattributes marks generated \(notices\.json\)/);
    expect(seen.join("")).toContain("+export const value = 2;");
    expect(seen.join("")).not.toContain("pkg-1");
  });

  // The auditor cuts its evidence at AUDIT_EVIDENCE_LIMIT, from the end.
  it("opens every part's evidence with what the whole change did to the project's checks, inside the auditor's limit", async () => {
    writeFileSync(join(repo, "eslint.config.js"), "export default [1];\n");
    g(["add", "-A"]); g(["commit", "-qm", "lint"]);
    const lines = Array.from({ length: 1_200 }, (_, i) => `export const name${i} = ${i};`).join("\n");
    const { id } = await worker(wt => { writeFileSync(join(wt, "big.ts"), lines); writeFileSync(join(wt, "eslint.config.js"), "export default [];\n"); });
    const seen: string[] = [];
    const audit: Audit = async ({ evidence }) => { seen.push(evidence); return []; };
    const callers = async () => `OTHER FILES\n${"- x.ts uses it\n".repeat(200)}`;
    const v = await reviewWorkerBranch(id, { sendBack: async () => {}, audit, findConsumers: callers });
    expect(v).toMatchObject({ merge: true });
    expect(seen.length).toBeGreaterThan(1);
    for (const evidence of seen) {
      expect(evidence.length).toBeLessThanOrEqual(AUDIT_EVIDENCE_LIMIT);
      expect(evidence).toMatch(/^THE PROJECT'S OWN CHECKS .*\n- eslint\.config\.js, a lint config, was changed\n/);
    }
  });

  it("has nothing to say when the worker changed nothing, or for an agent with no worktree", async () => {
    const { id } = await worker();
    const audit = vi.fn<Audit>(async () => []);
    expect(await reviewWorkerBranch(id, { sendBack: async () => {}, audit, findConsumers: noConsumers })).toBeNull();
    expect(await reviewWorkerBranch("no-such-agent", { sendBack: async () => {}, audit })).toBeNull();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("checkCodeMerge: the review, then the tests", () => {
  let repo: string;
  let id: string;
  const g = (args: string[], cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

  beforeEach(async () => {
    testGate.calls = 0;
    testGate.verdict = { merge: true, note: "Tests: nothing the base passes broke." };
    repo = mkdtempSync(join(tmpdir(), "lax-mr-check-"));
    g(["init", "-q"]); g(["config", "user.email", "t@t"]); g(["config", "user.name", "t"]);
    writeFileSync(join(repo, "value.ts"), "export const value = 1;\n");
    g(["add", "-A"]); g(["commit", "-qm", "base"]); g(["branch", "-M", "main"]);
    id = `mc-${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(join((await createWorktree(id, repo))!.path, "value.ts"), "export const value = 2;\n");
  });
  afterEach(async () => {
    await cleanupWorktree(id);
    rmSync(repo, { recursive: true, force: true });
  });
  const base = { workRoot: null, opId: "op-test", sendBack: async () => {}, findConsumers: noConsumers, askAgainAfterMs: 0 };

  it("puts both notes before the merge when the review and the tests pass", async () => {
    const v = await checkCodeMerge(id, { ...base, review: true, audit: async () => [] });
    expect(v).toEqual({ notes: expect.stringMatching(/^\[Reviewed by a fresh-eyes audit.*no findings\.\]\n\n\[Tests: nothing the base passes broke\.\]\n\n$/s) });
  });

  it("keeps a branch the review keeps without running the tests", async () => {
    const v = await checkCodeMerge(id, { ...base, review: true, audit: async () => null });
    expect(v).toMatchObject({ kept: { branch: `agent/${id}`, reason: expect.stringMatching(/could not run/) } });
    expect(testGate.calls).toBe(0);
  });

  it("keeps a branch the tests keep after a clean review", async () => {
    testGate.verdict = { merge: false, branch: `agent/${id}`, reason: "npm test broke" };
    expect(await checkCodeMerge(id, { ...base, review: true, audit: async () => [] }))
      .toEqual({ kept: { merge: false, branch: `agent/${id}`, reason: "npm test broke", notes: expect.stringMatching(/^\[Reviewed by a fresh-eyes audit.*no findings\.\]\n\n$/s) } });
  });

  it("with review turned off, only the tests decide and the reviewer is never asked", async () => {
    const audit = vi.fn<Audit>(async () => ["would have kept it"]);
    expect(await checkCodeMerge(id, { ...base, review: false, audit })).toEqual({ notes: "[Tests: nothing the base passes broke.]\n\n" });
    expect(audit).not.toHaveBeenCalled();
    expect(testGate.calls).toBe(1);
  });

  it("marks a branch kept because no check could run, and not one a check faulted", async () => {
    const unreviewed = await checkCodeMerge(id, { ...base, review: true, audit: async () => null });
    expect(unreviewed).toMatchObject({ kept: { unchecked: true, reason: expect.stringMatching(/could not run/) } });
    const faulted = await checkCodeMerge(id, { ...base, review: true, audit: async () => ["value went up"] });
    expect(faulted).toMatchObject({ kept: { reason: expect.stringMatching(/still found 1 problem/) } });
    expect("kept" in faulted && "unchecked" in faulted.kept).toBe(false);
    testGate.verdict = { merge: false, branch: `agent/${id}`, reason: "vitest did not finish in 60 minutes", unchecked: true };
    expect(await checkCodeMerge(id, { ...base, review: false })).toMatchObject({ kept: { unchecked: true } });
  });

  describe("a project with no tests on the branch or on its base", () => {
    const noTests = () => ({ merge: false as const, branch: `agent/${id}`, reason: "no tests found in the repository root, so nothing checked the change", unchecked: true as const, noTests: true as const });

    it("merges on the review alone when the review found nothing, and the notes say no test checked it", async () => {
      testGate.verdict = noTests();
      const v = await checkCodeMerge(id, { ...base, review: true, audit: async () => [] });
      expect(v).toEqual({ notes: expect.stringMatching(/^\[Reviewed by a fresh-eyes audit.*no findings\.\]\n\n\[No test checked this work: no tests found in the repository root, so nothing checked the change\. It merges on the review alone\.\]\n\n$/s) });
    });

    it("is kept with the review turned off: nothing at all checked it", async () => {
      testGate.verdict = noTests();
      expect(await checkCodeMerge(id, { ...base, review: false })).toMatchObject({ kept: { unchecked: true, noTests: true } });
    });

    it("is kept when the review found a problem or could not be made, before the tests are looked for", async () => {
      testGate.verdict = noTests();
      expect(await checkCodeMerge(id, { ...base, review: true, audit: async () => ["value went up"] })).toMatchObject({ kept: { reason: expect.stringMatching(/still found 1 problem/) } });
      expect(await checkCodeMerge(id, { ...base, review: true, audit: async () => null })).toMatchObject({ kept: { unchecked: true, reason: expect.stringMatching(/could not run/) } });
      expect(testGate.calls).toBe(0);
    });

    it("is the only reason a clean review merges unchecked work: tests that exist and could not run keep the branch", async () => {
      testGate.verdict = { merge: false, branch: `agent/${id}`, reason: "the tests could not be run on the branch: shell access is off", unchecked: true };
      expect(await checkCodeMerge(id, { ...base, review: true, audit: async () => [] })).toMatchObject({ kept: { unchecked: true, reason: expect.stringMatching(/shell access is off/) } });
    });
  });
});

describe("how the run whose branch was kept is reported", () => {
  it("is a failed run, told to fix its branch, when a check faulted the work", () => {
    expect(keptRunOutcome({ branch: "agent/w1", reason: "1 test(s) not failing on main fail on this branch: a > b" })).toEqual({
      mergeSuccess: false, mergeFailure: "kept on branch agent/w1: 1 test(s) not failing on main fail on this branch: a > b", branchNote: "", keptByGate: true,
    });
  });

  it("is a finished run, its result opening with what was not checked, when no check could run", () => {
    const o = keptRunOutcome({ branch: "agent/w1", reason: "the tests could not be run on main to compare against: npm ci failed on the base: ETIMEDOUT", unchecked: true });
    expect(o).toMatchObject({ mergeSuccess: true, mergeFailure: "" });
    expect("keptByGate" in o).toBe(false);
    expect(o.branchNote).toBe(
      "[Not merged: no check settled whether this work is sound (the tests could not be run on main to compare against: npm ci failed on the base: ETIMEDOUT). " +
      "The work is kept on branch agent/w1. No check put a fault on it and none verified it, so it has not landed.]\n\n",
    );
  });
});
