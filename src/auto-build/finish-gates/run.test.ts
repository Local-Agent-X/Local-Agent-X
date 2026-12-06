// The finish gates: when a build lands its plan's last chunk, the engine
// judges the whole app and attacks it before calling it done, fixes what it
// finds within its bounds, and names what is left. label-check's build ended
// at its last chunk and its chat asked the owner whether to start them
// (2026-11-23).
import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFinishGates, type SuiteJudging } from "./run.js";
import type { BreakerResult } from "./breakers.js";
import type { LoopOptions, LoopResult } from "../loop/types.js";
import type { ParsedChunk } from "../plan-parser.js";
import { recordLanded, recordOwed, recordSetAside } from "../failure-recovery.js";
import type { FinishProgress } from "./fix-chunk.js";
import { FIX_THE_CLASS } from "../chunk-review/skeptic-bar.js";
import { recordBuildTime } from "../failure-recovery.js";
import { finishDeadline, MIN_FINISH_MS } from "./time-limit.js";

const chunk = (n: number): ParsedChunk => ({ number: n, title: `c${n}`, phase: "Phase A", klass: "leaf", slice: "s", dependsOn: [], scenarios: "—", doneWhen: "d", rawSection: "" });
const dir = mkdtempSync(join(tmpdir(), "lax-finish-"));
const opts = (over: Partial<LoopOptions> = {}): LoopOptions => ({
  projectDir: dir, planPath: join(dir, "spec", "plan.md"), plan: { title: "p", chunks: [chunk(1), chunk(2)], phaseGatesRawSection: "", launchReadinessRows: [] } as never,
  startingChunk: 1, finishGates: true, ...over,
});
const done = (over: Partial<LoopResult> = {}): LoopResult => ({ status: "complete", lastChunk: 2, chunksCommitted: 2, haltReason: "", outcomes: [], events: [], ...over });
const failing = (file: string): SuiteJudging["failed"][number] => ({
  scenarioPath: `/h/${file}`, scenarioTitle: file, score: 3, passed: false, steps: [], metCriteria: [], failedCriteria: ["flag shown"], reasoning: "no flag", durationMs: 1,
});
const breakers = (...found: Array<Array<[BreakerResult["findings"][number]["severity"], string]>>) =>
  found.map((f, i): BreakerResult => ({ persona: ["hostile", "unlucky", "auditor", "quality"][i], status: "ran", findings: f.map(([severity, text]) => ({ severity, text })) }));

function harness(rounds: Array<{ suite: SuiteJudging; found: BreakerResult[] }>, fixResult: Partial<LoopResult> = {}) {
  let round = 0;
  const said: string[] = [];
  const buildFixes = vi.fn(async (o: LoopOptions) => ({ ...done(), chunksCommitted: o.plan.chunks.length, ...fixResult }));
  const judgeSuite = vi.fn(async () => rounds[Math.min(round, rounds.length - 1)].suite);
  const runBreakers = vi.fn(async () => rounds[Math.min(round++, rounds.length - 1)].found);
  return { said, buildFixes, judgeSuite, runBreakers, emit: (e: { message: string }) => { said.push(e.message); } };
}
const run = (h: ReturnType<typeof harness>, o = opts(), r = done(), reachedPlanEnd = true) =>
  runFinishGates({ opts: o, result: r, reachedPlanEnd, emit: h.emit, buildFixes: h.buildFixes, judgeSuite: h.judgeSuite, breakers: h.runBreakers as never });

describe("runFinishGates", () => {
  it("runs only for a build that opted in and landed the plan's last chunk", async () => {
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    expect(await run(h, opts({ finishGates: false }))).toEqual(done());
    expect(await run(h, opts(), done({ status: "halted", haltReason: "x" }))).toMatchObject({ status: "halted" });
    expect(await run(h, opts(), done(), false)).toEqual(done());
    expect(h.runBreakers).not.toHaveBeenCalled();
    // Which chunk landed last does not matter: a chunk set aside earlier lands after the plan's last.
    expect((await run(h, opts(), done({ lastChunk: 1 }))).openItems).toBeDefined();
  });

  it("a clean app: one round, no fixes, and only the checks a person must make are left open", async () => {
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: breakers([], [], [], []) }]);
    const out = await run(h);
    expect(h.buildFixes).not.toHaveBeenCalled();
    expect(out.status).toBe("complete");
    expect(out.openItems).toEqual(["the owner's walkthrough of the finished app is still to do"]);
  });

  it("turns failing scenarios and medium-or-worse findings into fix chunks, lists the low ones, then checks again", async () => {
    const h = harness([
      { suite: { failed: [failing("05-scan.md")], unjudged: [] }, found: breakers([["critical", "tab leak"]], [["low", "label clips"]], [], []) },
      { suite: { failed: [], unjudged: [] }, found: breakers([], [], [], []) },
    ]);
    const out = await run(h);
    // One fix chunk at a time in a serial build, worst first: the critical
    // finding before the failing scenarios, which rank as high.
    expect(h.buildFixes).toHaveBeenCalledTimes(2);
    const fixed = h.buildFixes.mock.calls.flatMap((c) => c[0].plan.chunks);
    expect(fixed.map((c) => [c.number, c.title, c.scenarios])).toEqual([
      [1012, "Finish fix 1: hostile findings", "—"],
      [1011, "Finish fix 1: failing scenarios", "05"],
    ]);
    expect(h.buildFixes.mock.calls[0][0]).toMatchObject({ skipWallProbe: true, finishGates: false, maxConcurrentChunks: 1, startingChunk: 1012 });
    expect(fixed[0].slice).toContain("[critical] tab leak");
    // The fixer is told to fix the class, which is what its reviewer checks.
    expect(fixed[0].slice).toContain(FIX_THE_CLASS);
    expect(out.chunksCommitted).toBe(4);
    expect(out.openItems).toEqual(["unlucky [low]: label clips", "the owner's walkthrough of the finished app is still to do"]);
  });

  it("stops when a round's fixes moved nothing, naming what is still open", async () => {
    const stuck = { suite: { failed: [failing("05-scan.md")], unjudged: [] }, found: breakers([], [], [], []) };
    const h = harness([stuck, stuck]);
    const out = await run(h);
    expect(h.buildFixes).toHaveBeenCalledTimes(1);
    expect(out.openItems?.[0]).toBe("scenario 05-scan.md fails (3/10): no flag");
    expect(h.said.some((m) => m.includes("did not move them"))).toBe(true);
  });

  it("at most two fix rounds; the third check only reports", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "a"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "b"]], [["medium", "c"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "d"]]) },
    ]);
    const out = await run(h);
    expect(h.buildFixes).toHaveBeenCalledTimes(2);
    expect(out.openItems).toContain("hostile [high]: d");
    expect(h.said.some((m) => m.includes("fix rounds used up"))).toBe(true);
    // From the second round on only critical and high are fixed: a break-it
    // agent finds new medium things every time it looks, and fixing them all
    // each round cost one build more than building it did (2026-11-25). The
    // medium finding is listed for the owner, not fixed and not lost.
    const second = h.buildFixes.mock.calls[1][0].plan.chunks.map((c: { title: string; slice: string }) => `${c.title} ${c.slice}`).join("\n");
    expect(second).toContain("[high] b");
    expect(second).not.toContain("[medium] c");
    expect(second).not.toContain("unlucky findings");
    expect(out.openItems).toContain("unlucky [medium]: c");
  });

  it("with a lead, the lead decides whether to fix again once the two rounds are spent, up to four", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "a"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "b"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "c"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "d"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "e"]]) },
    ]);
    const askLead = vi.fn(async (_lead: unknown, _s: unknown) => ({ action: "continue" as const, reasoning: "still worth it" }));
    const out = await runFinishGates({
      reachedPlanEnd: true, opts: opts({ buildLead: { projectDir: dir, originSessionId: "chat-x" } }), result: done(), emit: h.emit,
      buildFixes: h.buildFixes, judgeSuite: h.judgeSuite, breakers: h.runBreakers as never, askLead,
    });
    expect(h.buildFixes).toHaveBeenCalledTimes(4);
    expect(askLead).toHaveBeenCalledTimes(2);
    expect(askLead.mock.calls[0][1]).toMatchObject({ kind: "finish", evidence: expect.stringContaining("hostile [high]: c") });
    expect(out.openItems).toContain("hostile [high]: e");
  });

  it("a lead that says accept ends at the two rounds, listing what is open", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "a"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "b"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "c"]]) },
    ]);
    const askLead = vi.fn(async () => ({ action: "accept" as const, reasoning: "enough" }));
    const out = await runFinishGates({
      reachedPlanEnd: true, opts: opts({ buildLead: { projectDir: dir, originSessionId: "chat-x" } }), result: done(), emit: h.emit,
      buildFixes: h.buildFixes, judgeSuite: h.judgeSuite, breakers: h.runBreakers as never, askLead,
    });
    expect(h.buildFixes).toHaveBeenCalledTimes(2);
    expect(out.openItems).toContain("hostile [high]: c");
  });

  it("a fix round that does not land is an open item, and the build still ends complete", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "a"]]) },
      { suite: { failed: [], unjudged: [] }, found: breakers([]) },
    ], { status: "halted", haltReason: "chunk 1011 set aside", chunksCommitted: 0 });
    const out = await run(h);
    expect(out.status).toBe("complete");
    expect(out.openItems?.[0]).toBe("finish fix round 1 did not fully land: chunk 1011 set aside");
  });

  // Read from the build's ledger, not the run's outcomes: a chunk an earlier
  // run landed unverified is listed too, and so is a check of the whole build.
  it("lists every check that never ran on what landed, from this run or an earlier one", async () => {
    const project = mkdtempSync(join(tmpdir(), "lax-finish-owed-"));
    recordLanded(project, 2, [{ check: "build and tests", why: "`npm run build` could not run (cage pending), so the chunk's code was not built or tested" }]);
    recordOwed(project, { check: "phase A gate", why: "phase A's scenarios could not be judged: the judge could not start the app" });
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    const out = await run(h, opts({ projectDir: project }));
    expect(out.openItems?.slice(0, 2)).toEqual([
      "chunk 2 landed unverified: `npm run build` could not run (cage pending), so the chunk's code was not built or tested",
      "not checked by the build: phase A's scenarios could not be judged: the judge could not start the app",
    ]);
  });

  // Shop Helper's chunks 7 and 8 landed with their scenarios unjudged (a port
  // an orphan held refused the judge, 2026-11-29). The whole suite judged at
  // the finish has judged them; listing them as unverified would be false.
  it("settles a chunk's and a phase's unjudged scenarios once the whole suite is judged, and keeps them when it was not", async () => {
    const owed = (project: string) => {
      recordLanded(project, 7, [{ check: "held-out scenarios", why: "its held-out scenarios were not judged: something is already answering at :5173" }]);
      recordOwed(project, { check: "phase gate: Phase C — Visitor", why: "Phase C's scenarios were not judged at its gate" });
      recordLanded(project, 3, [{ check: "skeptic review", why: "the skeptic did not review it" }]);
    };
    const judged = mkdtempSync(join(tmpdir(), "lax-finish-settled-"));
    owed(judged);
    const out = await run(harness([{ suite: { failed: [], unjudged: [] }, found: [] }]), opts({ projectDir: judged }));
    expect(out.openItems?.filter((i) => i.includes("scenarios"))).toEqual([]);
    expect(out.openItems).toContain("chunk 3 landed unverified: the skeptic did not review it");

    const notJudged = mkdtempSync(join(tmpdir(), "lax-finish-unsettled-"));
    owed(notJudged);
    const out2 = await run(harness([{ suite: { failed: [], unjudged: [], note: "the sealed suite could not be judged: no .lax-launch.json" }, found: [] }]), opts({ projectDir: notJudged }));
    expect(out2.openItems?.filter((i) => i.includes("scenarios were not judged")).length).toBe(2);
  });

  it("a phone app is also owed a run on a device", async () => {
    const mobile = mkdtempSync(join(tmpdir(), "lax-finish-mobile-"));
    writeFileSync(join(mobile, "app.json"), "{}");
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    const out = await run(h, opts({ projectDir: mobile }));
    expect(out.openItems?.[0]).toContain("has not been run on a phone or emulator");
  });
});

// A pause, a quit or a crash in the finish checks used to start them over at
// round 1: the break-it agents ran again, the fix chunks were numbered 1011 on,
// and a new 1012 would have picked up the set-aside 1012's branch
// (label-check-sol, 2026-11-25).
// label-check-grok, 2026-11-27: "a second tab" and "a Cyrillic letter in your
// own medication list" were rated high on a one-person phone app and fixed.
describe("findings the app as built cannot meet", () => {
  it("are listed for the owner with why, and never become fix work", async () => {
    const found: BreakerResult[] = [{
      persona: "hostile", status: "ran", findings: [
        { severity: "high", text: "two tabs tear the list", reach: "unreachable", reachWhy: "a phone app has no second tab" },
        { severity: "high", text: "a spoofed lookup shows 'safe'", reach: "reachable", reachWhy: "the lookup service's answer" },
      ],
    }];
    const h = harness([{ suite: { failed: [], unjudged: [] }, found }, { suite: { failed: [], unjudged: [] }, found: [] }]);
    const out = await run(h);
    const fixed = h.buildFixes.mock.calls.flatMap((c) => c[0].plan.chunks);
    expect(fixed).toHaveLength(1);
    expect(fixed[0].slice).toContain("a spoofed lookup shows 'safe'");
    expect(fixed[0].slice).not.toContain("two tabs");
    expect(out.openItems).toContain("hostile [high, not reachable as built: a phone app has no second tab]: two tabs tear the list");
  });

  it("an app with only unreachable findings is not fixed at all", async () => {
    const found: BreakerResult[] = [{ persona: "hostile", status: "ran", findings: [{ severity: "critical", text: "x", reach: "unreachable", reachWhy: "needs a desktop browser" }] }];
    const h = harness([{ suite: { failed: [], unjudged: [] }, found }]);
    await run(h);
    expect(h.buildFixes).not.toHaveBeenCalled();
  });
});

describe("runFinishGates — where a stopped build left them", () => {
  const fix = (n: number): ParsedChunk => ({ ...chunk(n), title: `Finish fix 1: f${n}`, phase: "Finish", klass: "trunk" });
  const saved = (over: Partial<FinishProgress> = {}): FinishProgress => ({
    round: 1, fixRounds: 2, runBase: 0, fixes: [fix(1011), fix(1012), fix(1013)], done: [1011, 1012], open: ["unlucky [low]: label clips"], ...over,
  });

  it("goes on with the round's fix chunks not yet done, without judging that round again", async () => {
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    const progress: FinishProgress[] = [];
    const out = await run(h, opts({ finishProgress: saved(), onFinishProgress: (p) => progress.push(p) }));
    expect(h.buildFixes.mock.calls[0][0].plan.chunks.map((c) => c.number)).toEqual([1013]);
    // Round 1 was not judged again: the one judging is round 2's.
    expect(h.runBreakers).toHaveBeenCalledTimes(1);
    expect(h.said).toContain("finish checks, round 1: going on with its fix chunks (2 of 3 done before the build stopped)");
    expect(progress[0]).toMatchObject({ round: 1, done: [1011, 1012] });
    expect(out.openItems).toContain("unlucky [low]: label clips");
  });

  it("records each fix chunk that lands or is set aside, as it does", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "a"]]) },
      { suite: { failed: [], unjudged: [] }, found: [] },
    ]);
    h.buildFixes.mockImplementationOnce(async (o: LoopOptions) => { o.onChunkSettled?.(1011); return { ...done(), chunksCommitted: 1 }; });
    const progress: FinishProgress[] = [];
    await run(h, opts({ onFinishProgress: (p) => progress.push(p) }));
    expect(progress.map((p) => p.done)).toEqual([[], [1011]]);
  });

  it("numbers a new finish run past the fix chunks an earlier one set aside", async () => {
    const project = mkdtempSync(join(tmpdir(), "lax-finish-runs-"));
    recordSetAside(project, 1012, "autobuild/c1012", "still open");
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "a"]]) },
      { suite: { failed: [], unjudged: [] }, found: [] },
    ]);
    await run(h, opts({ projectDir: project }));
    expect(h.buildFixes.mock.calls[0][0].plan.chunks.map((c) => c.number)).toEqual([1111]);
  });

  it("builds the parts the lead split off a fix chunk that landed, in the same round", async () => {
    const project = mkdtempSync(join(tmpdir(), "lax-finish-split-"));
    mkdirSync(join(project, "spec"));
    writeFileSync(join(project, "spec", "plan.md"), [
      "# Plan", "## Split from chunk 1011 — Finish fix 1: hostile findings", "### Chunk 101101 — Stalled write",
      "- **Class:** trunk", "- **Slice:** s", "- **Depends on:** 1011", "- **Scenarios:** —", "- **Done when:** d",
    ].join("\n"));
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "a"]]) },
      { suite: { failed: [], unjudged: [] }, found: [] },
    ]);
    h.buildFixes.mockImplementationOnce(async () => ({ ...done(), chunksCommitted: 1, outcomes: [{ chunkNumber: 1011, action: "proceed", outcome: {} as never }] }));
    await run(h, opts({ projectDir: project, planPath: join(project, "spec", "plan.md") }));
    expect(h.buildFixes.mock.calls.map((c) => c[0].plan.chunks.map((x) => x.number))).toEqual([[1011], [101101]]);
  });
});

// The owner's ruling, 2026-11-27: the finish checks take no longer than
// building the app did. A Grok build spent hours on one fix chunk; a GPT
// build about six hours over five rounds.
describe("the finish checks' time limit", () => {
  it("is as long as the build's own building time, at least an hour, and a saved limit is kept", () => {
    const fresh = mkdtempSync(join(tmpdir(), "lax-finish-time-"));
    const now = Date.UTC(2026, 10, 27, 2, 0);
    expect(Date.parse(finishDeadline(fresh, undefined, now)) - now).toBe(MIN_FINISH_MS);
    recordBuildTime(fresh, 2 * 60 * 60_000);
    recordBuildTime(fresh, 30 * 60_000);
    expect(Date.parse(finishDeadline(fresh, undefined, now)) - now).toBe(150 * 60_000);
    expect(finishDeadline(fresh, "2026-11-27T03:00:00.000Z", now)).toBe("2026-11-27T03:00:00.000Z");
  });

  // label-check-grok, 2026-11-27: paused an hour into its finish checks, it came
  // back to "their time is up" and ended without checking the app again.
  it("time the build spent stopped does not count: a resume moves the limit on by it", () => {
    const fresh = mkdtempSync(join(tmpdir(), "lax-finish-time-"));
    const resumed = Date.parse("2026-11-27T16:04:49.000Z");
    // Set to end at 15:57:36, saved at 14:57:36 as the pause came, resumed at 16:04:49.
    expect(finishDeadline(fresh, "2026-11-27T15:57:36.000Z", resumed, "2026-11-27T14:57:36.000Z")).toBe("2026-11-27T17:04:49.000Z");
    // A saved time later than now (a clock moved back) never takes time away.
    expect(finishDeadline(fresh, "2026-11-27T15:57:36.000Z", resumed, "2026-11-27T18:00:00.000Z")).toBe("2026-11-27T15:57:36.000Z");
  });

  it("each save of the progress says when it was made", async () => {
    const saves: FinishProgress[] = [];
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: breakers([["high", "x"]], [], [], []) }, { suite: { failed: [], unjudged: [] }, found: [] }]);
    await run(h, opts({ onFinishProgress: (p: FinishProgress) => { saves.push(p); } }));
    expect(saves.length).toBeGreaterThan(0);
    for (const p of saves) expect(Date.parse(p.savedAt ?? "")).not.toBeNaN();
  });

  it("once it is up, no fix chunk is started, and what they would have fixed goes on the owner's list", async () => {
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    const fix = (n: number): ParsedChunk => ({ ...chunk(n), title: `Finish fix 1: f${n}`, phase: "Finish", klass: "trunk", slice: `fix ${n}` });
    const timedOut: FinishProgress = {
      round: 1, fixRounds: 2, runBase: 0, fixes: [fix(1011), fix(1012)], done: [1011], open: [], deadline: "2000-01-01T00:00:00.000Z",
    };
    const out = await run(h, opts({ finishProgress: timedOut }));
    expect(h.buildFixes).not.toHaveBeenCalled();
    expect(h.runBreakers).not.toHaveBeenCalled();
    expect(out.openItems?.some((i) => i.includes("not started (the finish checks' time was up)"))).toBe(true);
    expect(h.said.some((m) => m.includes("their time is up"))).toBe(true);
  });

  // Shop Helper's time ran out with a critical (a second empty store made
  // offline) and two highs not started. The owner's ruling (2026-11-29): the
  // time limit never leaves a critical or high finding unfixed.
  it("once it is up, a critical or high fix is still built and checked again; the rest are listed", async () => {
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    const fix = (n: number, severity: string): ParsedChunk => ({ ...chunk(n), title: `Finish fix 1: f${n}`, phase: "Finish", klass: "trunk", slice: `found:\n- [${severity}] thing ${n}` });
    const timedOut: FinishProgress = {
      round: 1, fixRounds: 2, runBase: 0, fixes: [fix(1011, "medium"), fix(1012, "critical"), fix(1013, "high")], done: [], open: [], deadline: "2000-01-01T00:00:00.000Z",
    };
    const out = await run(h, opts({ finishProgress: timedOut }));
    expect(h.buildFixes.mock.calls.flatMap((c) => c[0].plan.chunks.map((x) => x.number))).toEqual([1012, 1013]);
    // Round 2 judged the app again, though the time was up.
    expect(h.runBreakers).toHaveBeenCalledTimes(1);
    expect(out.openItems?.filter((i) => i.includes("not started"))).toEqual([expect.stringContaining("thing 1011")]);
  });
});

describe("a parallel build's finish fixes", () => {
  it("hands a round's fix chunks over together, worst first, each with the files its findings name", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["medium", "slow list in src/ui/List.tsx"]], [["critical", "second store, src/data/owner.ts:35"]], [], []) },
      { suite: { failed: [], unjudged: [] }, found: [] },
    ]);
    await runFinishGates({ opts: opts({ maxConcurrentChunks: 4 }), result: done(), reachedPlanEnd: true, emit: h.emit, buildFixes: h.buildFixes, judgeSuite: h.judgeSuite, breakers: h.runBreakers as never, parallelFixes: true });
    expect(h.buildFixes).toHaveBeenCalledTimes(1);
    const call = h.buildFixes.mock.calls[0][0];
    expect(call.maxConcurrentChunks).toBe(4);
    expect(call.plan.chunks.map((c) => [c.title, c.footprint])).toEqual([
      ["Finish fix 1: unlucky findings", ["src/data/owner.ts"]],
      ["Finish fix 1: hostile findings", ["src/ui/List.tsx"]],
    ]);
  });
});

// label-check-sol (2026-11-25): every round sent the break-it agents at the
// whole app again, and each found a fresh batch (17 findings, then 19), so the
// finish fixes cost more than the build. Each angle now attacks once; a later
// round re-checks the findings the fixes took on, and what the fixes changed.
describe("the finish rounds converge", () => {
  type BreakArgs = { attack?: Array<{ name: string }>; rechecks?: Array<{ persona: string; findings: Array<{ text: string }> }> };
  const argsOf = (h: ReturnType<typeof harness>, call: number) => (h.runBreakers.mock.calls[call] as unknown[])[0] as BreakArgs;

  it("the attack is aimed at what the build changed since it started, when that is known", async () => {
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    await run(h, opts({ buildFrom: "abc123" }));
    expect((h.runBreakers.mock.calls[0] as unknown[])[0]).toMatchObject({ changedFrom: "abc123" });
    const unknown = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    await run(unknown);
    expect((unknown.runBreakers.mock.calls[0] as unknown[])[0]).not.toHaveProperty("changedFrom");
  });

  it("round 2 re-checks the fixed findings and does not attack the app again", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["critical", "tab leak"]], [], [["medium", "README promises export"], ["low", "typo"]], []) },
      { suite: { failed: [], unjudged: [] }, found: [] },
    ]);
    await run(h);
    expect(h.runBreakers).toHaveBeenCalledTimes(2);
    expect(argsOf(h, 0).attack?.map((p) => p.name)).toEqual(["hostile", "unlucky", "auditor", "quality", "design"]);
    const second = argsOf(h, 1);
    expect(second.attack).toEqual([expect.objectContaining({ name: "design" })]);
    expect(second.rechecks?.map((c) => [c.persona, c.findings.map((f) => f.text)])).toEqual([
      ["hostile", ["tab leak"]],
      ["auditor", ["README promises export"]],
    ]);
  });

  it("round 2 builds fixes only for what the re-check still finds, not a fresh batch", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "tab leak"]], [], [], []) },
      // The re-check: the leak is still there.
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "tab leak still reproduces"]]) },
      { suite: { failed: [], unjudged: [] }, found: [] },
    ]);
    await run(h);
    const fixed = h.buildFixes.mock.calls.flatMap((c) => c[0].plan.chunks.map((x) => x.slice));
    expect(fixed).toHaveLength(2);
    expect(fixed[1]).toContain("tab leak still reproduces");
    // Round 3 re-checks round 2's fix only.
    expect(argsOf(h, 2).rechecks?.map((c) => c.findings.map((f) => f.text))).toEqual([["tab leak still reproduces"]]);
    expect(argsOf(h, 2).attack).toEqual([expect.objectContaining({ name: "design" })]);
  });

  it("an angle whose attack never answered attacks in the next round; one that ran does not", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: [...breakers([["high", "a"]]), { persona: "unlucky", status: "not-run", findings: [], note: "timed out" }] },
      { suite: { failed: [], unjudged: [] }, found: [] },
    ]);
    await run(h);
    expect(argsOf(h, 1).attack?.map((p) => p.name)).toEqual(["unlucky", "auditor", "quality", "design"]);
  });

  it("keeps what to re-check across a restart in the middle of a fix round", async () => {
    const h = harness([{ suite: { failed: [], unjudged: [] }, found: [] }]);
    const progress: FinishProgress[] = [];
    const fix = { ...chunk(1011), title: "Finish fix 1: hostile findings", phase: "Finish", klass: "trunk" as const, slice: "found:\n- [high] tab leak" };
    await run(h, opts({
      finishProgress: {
        round: 1, fixRounds: 2, runBase: 0, fixes: [fix], done: [], open: [],
        attacked: ["hostile", "unlucky", "auditor", "quality", "design"], rechecks: [{ persona: "hostile", findings: [{ severity: "high", text: "tab leak" }] }],
      },
      onFinishProgress: (p) => progress.push(p),
    }));
    expect(argsOf(h, 0).attack).toEqual([]);
    expect(argsOf(h, 0).rechecks).toEqual([{ persona: "hostile", findings: [{ severity: "high", text: "tab leak" }] }]);
    expect(progress[0]).toMatchObject({ attacked: ["hostile", "unlucky", "auditor", "quality", "design"] });
  });

  it("saves what the next round re-checks with the round's fix chunks", async () => {
    const h = harness([
      { suite: { failed: [], unjudged: [] }, found: breakers([["high", "a"]]) },
      { suite: { failed: [], unjudged: [] }, found: [] },
    ]);
    const progress: FinishProgress[] = [];
    await run(h, opts({ onFinishProgress: (p) => progress.push(p) }));
    expect(progress[0]).toMatchObject({ round: 1, rechecks: [{ persona: "hostile", findings: [{ severity: "high", text: "a" }] }] });
    // Only the angle that answered has had its attack; the rest attack next round.
    expect(progress[0].attacked).toEqual(["hostile"]);
  });
});
