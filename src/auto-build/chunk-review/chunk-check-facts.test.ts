/**
 * What a build's chunk did to the project's own checks: read from its diff
 * (its start commit to the work tree, new files included), given to the judge
 * and the skeptic, kept on the outcome for the lead and the owner, and no part
 * of the review's verdict.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tasks = vi.hoisted(() => [] as string[]);
vi.mock("../agents/chunk-runner.js", () => ({
  SKEPTIC_PROBE_DIR: ".skeptic",
  runChunkAgent: async ({ task }: { task: string }) => {
    tasks.push(task);
    return { stdout: "", exitCode: 0, durationMs: 1, skepticVerdict: { verdict: "holds", ground: "", finding: "tried it", followUps: [] } };
  },
}));

import { parsePlanText } from "../plan-parser.js";
import { landedBatchReport } from "../loop/lead-batch.js";
import { buildSummaryText } from "../orchestrator/run-summary.js";
import type { LoopResult } from "../loop.js";
import type { OrchestratorState } from "../orchestrator/state.js";
import { defaultChunkJudge } from "./chunk-judge.js";
import { runChunkReviewWithJudgment } from "./index.js";

const plan = parsePlanText([
  "# Plan", "## Phase A — Core", "### Chunk 3 — Booking", "- **Class:** trunk → `/senior-engineer`", "- **Slice:** a visitor books a slot.",
  "- **Depends on:** —", "- **Scenarios:** —", "- **Done when:** it books.",
].join("\n"));
const report = { status: "done" as const, doneWhen: "met" as const, note: "done", specGaps: "", launchReadiness: [], machineBlocked: [], ownerQuestion: "" };
const FACTS = ["tsconfig.json, a type-check config, was changed: `strict` was set to false", "1 more line with `@ts-ignore` (new.ts)"];

let dir = "";
let preSha = "";
const g = (...args: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf-8" }).trim();
const loosen = (): void => {
  writeFileSync(join(dir, "tsconfig.json"), "{\"compilerOptions\":{\"strict\":false}}");
  writeFileSync(join(dir, "new.ts"), "// @ts-ignore\nexport const n = 1;\n");
};
const review = (build: () => Promise<unknown> = async () => null) => runChunkReviewWithJudgment({
  chunk: plan.chunks[0], allChunks: plan.chunks, plan, report, changed: ["tsconfig.json"], projectDir: dir, preSha,
  chunkJudge: { judge: defaultChunkJudge, preSha, baseProjectDir: dir },
}, undefined, undefined, build as never);

beforeEach(() => {
  tasks.length = 0;
  dir = mkdtempSync(join(tmpdir(), "lax-chunk-checks-"));
  g("init", "-q", "-b", "main");
  writeFileSync(join(dir, "tsconfig.json"), "{\"compilerOptions\":{\"strict\":true}}");
  g("add", "-A"); g("commit", "-qm", "base");
  preSha = g("rev-parse", "HEAD");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

describe("what a chunk did to the project's checks", () => {
  it("is in the skeptic's task and on the outcome, and the chunk proceeds as it would have", async () => {
    const plain = await review();
    expect(plain.action).toBe("proceed");
    expect("checkFacts" in plain).toBe(false);
    loosen();
    const outcome = await review();
    expect({ ...outcome, checkFacts: undefined }).toEqual({ ...plain, checkFacts: undefined });
    expect(outcome.checkFacts).toEqual(FACTS);
    expect(tasks[0]).not.toContain("project's checks");
    for (const fact of FACTS) expect(tasks[1]).toContain(`- ${fact}\n`);
  });

  it("is on the outcome of a chunk sent back before its skeptic ran", async () => {
    loosen();
    const outcome = await review(async () => ({ gate: "build-exec", action: "push_back", reasoning: "npm test failed" }));
    expect(outcome).toMatchObject({ action: "push_back", reasoning: "npm test failed", checkFacts: FACTS });
    expect(tasks).toEqual([]);
  });

  it("reaches the lead in the batch report and the owner in the run's summary", async () => {
    loosen();
    const outcomes: LoopResult["outcomes"] = [{ chunkNumber: 3, outcome: await review(), action: "proceed" }];
    const state = { phase: "complete", chunksCommitted: 1, totalChunks: 1, currentChunk: 3, projectDir: dir } as OrchestratorState;
    for (const text of [landedBatchReport(plan.chunks, 1, outcomes, [3]), buildSummaryText(state, { outcomes } as LoopResult)]) {
      expect(text).toContain(FACTS.join("; "));
    }
  });
});
