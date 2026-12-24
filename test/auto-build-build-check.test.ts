/**
 * What the build check makes of a page that throws on load, and of a command
 * cut off at its limit: the verdict the build engine acts on, through the real
 * gate and the chunk review.
 *
 * Only the two outside programs are stood in for: the project's command (its
 * outcome, so a cut-off run costs no waiting) and the headless page load (its
 * reading). The timings a command has on record are the real ones, in a data
 * folder of this file's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CagedRunOptions, CagedRunOutcome, CagedSpawnSpec } from "../src/tools/caged-spawn.js";
import type { SmokeResult } from "../src/auto-build/scenario-scorer/smoke.js";

const EXITED_CLEAN: CagedRunOutcome = { kind: "exit", code: 0, signal: null, stdout: "", stderr: "", durationMs: 1, sandboxMode: "host" };
const CUT_OFF: CagedRunOutcome = { kind: "timeout", stdout: "", stderr: "", durationMs: 1 };
const CLEAN_PAGE: SmokeResult = { consoleErrors: [], pageErrors: [], rootMounted: true };

const seam = vi.hoisted(() => ({
  command: null as unknown as CagedRunOutcome,
  page: null as unknown as SmokeResult,
  limits: [] as number[],
  loaded: [] as string[],
}));
vi.mock("../src/tools/caged-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/tools/caged-spawn.js")>()),
  runCaged: async (_spec: CagedSpawnSpec, opts: CagedRunOptions) => {
    seam.limits.push(opts.timeoutMs);
    return seam.command;
  },
}));
vi.mock("../src/auto-build/scenario-scorer/smoke.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/auto-build/scenario-scorer/smoke.js")>()),
  smokeUrl: async (url: string) => {
    seam.loaded.push(url);
    return seam.page;
  },
}));

import { runChunkReviewWithJudgment } from "../src/auto-build/chunk-review/index.js";
import { FIRST_LIMIT_MS, noteCommandFinished } from "../src/auto-build/chunk-review/command-timings.js";
import { BUILD_CHECK, type ChunkJudge } from "../src/auto-build/chunk-review/chunk-verdict.js";
import type { ParsedChunk } from "../src/auto-build/plan-parser.js";

/** The first limit as a reason states it. */
const FIRST_LIMIT = `${FIRST_LIMIT_MS / 1000}s`;

const CHUNK: ParsedChunk = {
  number: 3, title: "Score board", phase: "Phase 1", klass: "trunk", slice: "the score board",
  dependsOn: [], scenarios: "—", doneWhen: "the board shows the score.", rawSection: "",
};

const approves = vi.fn<ChunkJudge>(async () => ({
  scenarios: { status: "not-run", reason: "the chunk names no scenario", scores: [] },
  skeptic: { status: "holds", finding: "" },
}));

let root: string;
let projectDir: string;

/** The review of a chunk its worker reports done and its judge approves, so
 *  only the build check can send it back. */
const review = () => runChunkReviewWithJudgment({
  chunk: CHUNK, allChunks: [CHUNK], projectDir,
  plan: { title: "Test plan", chunks: [CHUNK], phaseGatesRawSection: "", launchReadinessRows: [] },
  report: { status: "done", doneWhen: "met", note: "The board renders.", specGaps: "", launchReadiness: [], machineBlocked: [], ownerQuestion: "" },
  chunkJudge: { judge: approves, preSha: "abc1234", baseProjectDir: projectDir },
});

const hasScripts = (scripts: Record<string, string>) =>
  writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "app", private: true, scripts }));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-build-check-"));
  projectDir = join(root, "project");
  mkdirSync(projectDir);
  vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
  seam.command = EXITED_CLEAN;
  seam.page = CLEAN_PAGE;
  seam.limits = [];
  seam.loaded = [];
  approves.mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("the build check loads the built page", () => {
  beforeEach(() => {
    hasScripts({ build: "vite build" });
    mkdirSync(join(projectDir, "dist"));
    writeFileSync(join(projectDir, "dist", "index.html"), "<!doctype html><div id=\"root\"></div>");
  });

  it("sends the chunk back for a single uncaught error on load, quoting it", async () => {
    const error = "pageerror: Cannot read properties of undefined (reading 'score')";
    seam.page = { consoleErrors: [error], pageErrors: [error], rootMounted: true };
    const outcome = await review();
    expect(outcome.action).toBe("push_back");
    expect(outcome.findings[0]).toMatchObject({ gate: "build-exec", action: "push_back", pageReading: true });
    expect(outcome.reasoning).toMatch(/on load/);
    expect(outcome.reasoning).toContain(error);
    expect(approves).not.toHaveBeenCalled();
  });

  // What the page load reads from a plain console.error: nothing was thrown.
  it("sends the chunk back for an error the page only logs, quoting it", async () => {
    const error = "Failed to load the saved scores";
    seam.page = { consoleErrors: [error], pageErrors: [], rootMounted: true };
    const outcome = await review();
    expect(outcome.action).toBe("push_back");
    expect(outcome.findings[0]).toMatchObject({ gate: "build-exec", action: "push_back", pageReading: true });
    expect(outcome.reasoning).toContain(error);
    expect(approves).not.toHaveBeenCalled();
  });

  it("lets the chunk proceed when the same page logs no error", async () => {
    const outcome = await review();
    expect(seam.loaded).toHaveLength(1);
    expect(outcome).toMatchObject({ action: "proceed", findings: [] });
    expect(outcome.owed).toBeUndefined();
  });
});

describe("the build check cuts a test command off at its limit", () => {
  beforeEach(() => {
    hasScripts({ test: "vitest run" });
    seam.command = CUT_OFF;
  });

  it("sends the chunk back when the command used to finish here", async () => {
    noteCommandFinished(projectDir, "npm test", 42_000);
    const outcome = await review();
    expect(outcome.action).toBe("push_back");
    expect(outcome.findings[0]).toMatchObject({ gate: "build-exec", action: "push_back" });
    // The command, the limit it was cut at, and the finish it used to reach.
    expect(outcome.reasoning).toContain("npm test");
    expect(outcome.reasoning).toMatch(new RegExp(`did not finish.*${FIRST_LIMIT}.*finished in 42s`));
    expect(approves).not.toHaveBeenCalled();
  });

  it("counts the shortest finish on record as one", async () => {
    noteCommandFinished(projectDir, "npm test", 1);
    const outcome = await review();
    expect(outcome.action).toBe("push_back");
    expect(outcome.findings[0]).toMatchObject({ gate: "build-exec", action: "push_back" });
    expect(outcome.reasoning).toMatch(/did not finish/);
  });

  it("owes the check, and holds nothing against the chunk, when the command never finished here", async () => {
    const outcome = await review();
    expect(outcome).toMatchObject({ action: "proceed", findings: [] });
    expect(outcome.owed).toEqual([{ check: BUILD_CHECK, why: expect.stringContaining("npm test") }]);
    expect(outcome.owed?.[0].why).toMatch(new RegExp(`did not finish.*${FIRST_LIMIT}.*twice as long`));

    // Cut off again it still has no finish on record, and it did get the time.
    expect((await review()).action).toBe("proceed");
    expect(seam.limits).toEqual([FIRST_LIMIT_MS, 2 * FIRST_LIMIT_MS]);
  });
});
