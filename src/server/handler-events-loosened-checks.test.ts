/**
 * What a code worker's branch did to the project's own checks reaches whoever
 * reads the run, merged or kept, with the review on or off, and changes no
 * verdict. The worktree, the merge, git and the reading of the diff are real;
 * the test gate and the reviewing model only answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { dataDir, stand } = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  const { tmpdir: tmp } = await import("node:os");
  const { join: path } = await import("node:path");
  return {
    dataDir: fs.mkdtempSync(path(tmp(), "lax-loosened-merge-data-")),
    stand: { review: true, tests: null as unknown, findings: [] as string[] | null, evidence: [] as string[] },
  };
});
vi.mock("../agency/merge-gate.js", () => ({ gateCodeMerge: async () => stand.tests }));
vi.mock("../classifiers/regression-audit.js", async (orig) => ({
  ...(await orig<object>()),
  auditRegressionRisk: async ({ evidence }: { evidence: string }) => { stand.evidence.push(evidence); return stand.findings; },
}));
vi.mock("../classifiers/classify-with-llm.js", async (orig) => ({ ...(await orig<object>()), BREAKER_COOLDOWN_MS: 0 }));
vi.mock("../providers/resolve-regression-audit-provider.js", () => ({ resolveRegressionAuditProvider: async () => null }));
vi.mock("../lax-data-dir.js", async (orig) => ({ ...(await orig<object>()), getLaxDir: () => dataDir }));
vi.mock("../config.js", async (orig) => {
  const real = await orig<typeof import("../config.js")>();
  return { ...real, getRuntimeConfig: () => ({ ...real.loadConfig(), workerCodeReview: stand.review }) };
});

import { mergeBackRunWork } from "./handler-events.js";
import { finishedRunFailure, judgeFinishedRun } from "../agents/result-guard.js";
import { cleanupWorktree, createWorktree } from "../agency/worktree-lifecycle.js";
import { REAL_PROCESS_TEST_TIMEOUT_MS } from "../real-process-tests.test-helper.js";

const FACT = "tsconfig.json, a type-check config, was changed: `strict` was set to false";
const PASSED = { merge: true, note: "Tests: nothing the base passes broke." };
let repo = "";
let id = "";
let worktree = "";
const g = (args: string[], cwd = repo): string => execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();
const write = (root: string, strict: boolean, value: number): void => {
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict } }));
  writeFileSync(join(root, "value.ts"), `export const value = ${value};\n`);
};
const sendBack = vi.fn(async (_message: string) => {});
const mergeBack = () => mergeBackRunWork(id, "set the value", { workRoot: null, opId: "op-test", signal: new AbortController().signal, sendBack });
const kept = (more: object = {}) => ({ merge: false, branch: `agent/${id}`, reason: "1 test fails here", ...more });

beforeEach(async () => {
  Object.assign(stand, { review: true, tests: PASSED, findings: [], evidence: [] });
  sendBack.mockReset();
  repo = mkdtempSync(join(tmpdir(), "lax-loosened-merge-"));
  g(["init", "-q", "-b", "main"]); g(["config", "user.email", "t@t"]); g(["config", "user.name", "t"]);
  write(repo, true, 1);
  g(["add", "-A"]); g(["commit", "-qm", "base"]);
  id = `lc-${Math.random().toString(36).slice(2, 8)}`;
  worktree = (await createWorktree(id, repo))!.path;
  write(worktree, false, 2);
}, REAL_PROCESS_TEST_TIMEOUT_MS);
afterEach(async () => {
  await cleanupWorktree(id);
  rmSync(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, REAL_PROCESS_TEST_TIMEOUT_MS);

describe.each([["on", true], ["off", false]])("with the review %s", (_name, review) => {
  beforeEach(() => { stand.review = review; });

  it("a merged branch's report opens with the fact, and it merged as it would have", async () => {
    const back = await mergeBack();
    expect(back).toMatchObject({ mergeSuccess: true, mergeFailure: "" });
    expect(back.branchNote).toContain(FACT);
    expect(back.branchNote).toContain("nothing the base passes broke");
    expect(g(["show", "main:value.ts"])).toBe("export const value = 2;");
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("a branch the tests faulted is kept with the fact, and is still the failure it was", async () => {
    stand.tests = kept();
    const back = await mergeBack();
    expect(back).toMatchObject({ mergeSuccess: false, keptByGate: true, mergeFailure: `kept on branch agent/${id}: 1 test fails here` });
    expect(back.branchNote).toContain(FACT);
    expect(back.branchNote.includes("Reviewed by a fresh-eyes audit")).toBe(review);
    expect(g(["show", "main:value.ts"])).toBe("export const value = 1;");
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("a branch no check could settle is kept with the fact, and is still not a failure", async () => {
    stand.tests = kept({ unchecked: true });
    const back = await mergeBack();
    expect(back).toMatchObject({ mergeSuccess: true, mergeFailure: "" });
    expect(back.branchNote).toMatch(/^\[Not merged: no check settled/);
    expect(back.branchNote).toContain(FACT);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("a branch that no longer merges into its base carries the fact too", async () => {
    write(repo, true, 9);
    g(["commit", "-qam", "base moved"]);
    const back = await mergeBack();
    expect(sendBack).toHaveBeenCalledTimes(1);
    expect(back.branchNote).toContain(FACT);
    expect(g(["show", "main:value.ts"])).toBe("export const value = 9;");
  }, REAL_PROCESS_TEST_TIMEOUT_MS);
});

describe("with the review on", () => {
  it("a branch the review kept, or could not review, carries the fact", async () => {
    stand.findings = ["value went up"];
    expect((await mergeBack()).branchNote).toContain(FACT);
  }, REAL_PROCESS_TEST_TIMEOUT_MS);

  it("says nothing of a check the worker put back when the review sent it back", async () => {
    stand.findings = ["strict was turned off"];
    sendBack.mockImplementation(async () => { write(worktree, true, 2); stand.findings = []; });
    const back = await mergeBack();
    expect(stand.evidence[0]).toContain(FACT);
    expect(stand.evidence.at(-1)).not.toContain("THE PROJECT'S OWN CHECKS");
    expect(back.branchNote).toContain("after 1 round of fixes: no findings");
    expect(back.branchNote).not.toContain("tsconfig.json");
  }, REAL_PROCESS_TEST_TIMEOUT_MS);
});

it("the fact in a run's report does not change whether the run succeeded", () => {
  const note = `[The project's own checks, read from this work's diff: ${FACT}. Stated for you to weigh.]\n\n`;
  for (const shortfall of [null, "it was cancelled"]) {
    const facts = { shortfall, committedWork: true };
    for (const report of ["Set the value to 2.", ""]) {
      expect(finishedRunFailure(facts, note + report)).toEqual(finishedRunFailure(facts, report));
      expect(judgeFinishedRun({ ...facts, canCommit: true }, note + report).success).toBe(judgeFinishedRun({ ...facts, canCommit: true }, report).success);
    }
  }
});
