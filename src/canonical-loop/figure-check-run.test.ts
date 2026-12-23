// A figures check sized to the deliverable: a share of its figures (or the
// rest, or all), checked in passes of six, three at a time, each with its own
// budget, and one outcome when the last pass ends. A 40-figure deck used to get
// the same 3-7 value spot check as a 5-figure one (owner's call, 2026-11-24).
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prevLaxDir = process.env.LAX_DATA_DIR;
const laxDir = realpathSync(mkdtempSync(join(tmpdir(), "lax-figure-run-")));
process.env.LAX_DATA_DIR = laxDir;
mkdirSync(join(laxDir, "sessions"), { recursive: true });
afterAll(() => {
  if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevLaxDir;
  rmSync(laxDir, { recursive: true, force: true });
});

const passes = vi.hoisted(() => ({ submitted: [] as Array<{ id: string; deliverables: string[]; figures?: string[] }>, seq: 0 }));
vi.mock("./verification-submit.js", () => ({
  submitVerificationOp: async (input: { deliverables: string[]; figures?: string[] }, beforeStart?: (id: string) => void) => {
    const id = `op_pass_${passes.seq++}`;
    passes.submitted.push({ id, deliverables: input.deliverables, figures: input.figures });
    beforeStart?.(id);
    return true;
  },
}));

const { planFigureCheck, startFigureCheck, figureBatchEnded, settledFigures, MAX_FIGURES_PER_CHECK, _resetFigureCheckRunsForTests } = await import("./figure-check-run.js");
const { figureLedger, recordCheckedFigures } = await import("./figure-check-ledger.js");
const { _resetFigureCheckNotesForTests, lastFigureCheckText } = await import("./figure-check-note.js");
const { _resetCommandNumbersForTests, recordCommandNumbers } = await import("../data-lineage/command-numbers.js");
const { trackUsage } = await import("../cost-tracker.js");

/** A markdown deliverable with `n` figures, one per section. */
function report(n: number): string {
  const path = join(laxDir, `report-${passes.seq++}-${n}.md`);
  writeFileSync(path, Array.from({ length: n }, (_, i) => `# Part ${i + 1}\nThe price was ${10 + i}.5¢.\n`).join("\n"));
  return path;
}

/** A pass's final text: every listed figure answered `answer`, or as `per` says. */
function verdictFor(figures: string[], answer = "yes", per: Record<number, string> = {}): string {
  const ns = figures.map((l) => Number(l.match(/^#(\d+)/)![1]));
  const rows = ns.map((n) => `| #${n} | price | x | x | ${per[n] ?? answer} |`);
  const bad = ns.some((n) => (per[n] ?? answer) === "no");
  return [`VERDICT: ${bad ? "DISCREPANCIES" : "CONFIRMED"}`, "| # | value | deliverable says | source says | match? |", "|---|---|---|---|---|", ...rows].join("\n");
}

const parentOp = { id: "op_parent", task: "build the report" } as never;

beforeEach(() => {
  passes.submitted = [];
  _resetFigureCheckRunsForTests();
  _resetFigureCheckNotesForTests();
  _resetCommandNumbersForTests();
});

describe("what a check covers", () => {
  it("a routine check covers a share sized to the file; all covers every figure", async () => {
    const path = report(40);
    const routine = await planFigureCheck([path], "routine");
    expect(routine.total).toBe(40);
    expect(routine.batches.flatMap((b) => b.listed)).toHaveLength(16);
    expect(routine.batches.map((b) => b.listed.length)).toEqual([6, 6, 4]);
    const all = await planFigureCheck([path], "all");
    expect(all.batches.flatMap((b) => b.listed)).toHaveLength(40);
  });

  it("a data file with thousands of figures gets a capped check, routine or asked for, and the rest goes on from there", async () => {
    const path = report(4000);
    const routine = await planFigureCheck([path], "routine");
    expect(routine.total).toBe(4000);
    expect(routine.batches.flatMap((b) => b.listed)).toHaveLength(MAX_FIGURES_PER_CHECK.routine);
    expect(routine.batches.length).toBeLessThanOrEqual(4);
    const all = await planFigureCheck([path], "all");
    expect(all.batches.flatMap((b) => b.listed)).toHaveLength(MAX_FIGURES_PER_CHECK.all);
    const first = all.batches.flatMap((b) => b.listed.map((l) => l.figure.id));
    recordCheckedFigures(path, new Map(first.map((id) => [id, true])));
    const rest = (await planFigureCheck([path], "rest")).batches.flatMap((b) => b.listed.map((l) => l.figure.id));
    expect(rest).toHaveLength(MAX_FIGURES_PER_CHECK.rest);
    expect(rest.some((id) => first.includes(id))).toBe(false);
  });

  it("the cap spans every file in the check", async () => {
    const plan = await planFigureCheck([report(4000), report(4000)], "routine");
    expect(plan.batches.flatMap((b) => b.listed)).toHaveLength(MAX_FIGURES_PER_CHECK.routine);
  });

  it("a file read and found to hold no figure has nothing to check, not an open-ended pass", async () => {
    const spec = join(laxDir, `spec-${passes.seq++}.md`);
    writeFileSync(spec, "# Design\n\nLight background, blue accents, 1 tap to check in.\n");
    const plan = await planFigureCheck([spec], "routine");
    expect(plan.batches).toEqual([]);
    expect(plan.total).toBe(0);
  });

  it("after a correction, the routine re-check takes the corrected figure even when the share is already confirmed", async () => {
    const path = report(10);
    const ids = Array.from({ length: 10 }, (_, i) => `s${i + 1}#1`);
    recordCheckedFigures(path, new Map(ids.map((id) => [id, id !== "s4#1"])));
    const plan = await planFigureCheck([path], "routine");
    expect(plan.batches.flatMap((b) => b.listed.map((l) => l.figure.id))).toEqual(["s4#1"]);
  });

  it("the rest skips what was confirmed, and takes a figure that did not match first", async () => {
    const path = report(10);
    recordCheckedFigures(path, new Map([["s1#1", true], ["s2#1", true], ["s3#1", false]]));
    const rest = await planFigureCheck([path], "rest");
    const ids = rest.batches.flatMap((b) => b.listed.map((l) => l.figure.id));
    expect(ids).toHaveLength(8);
    expect(ids[0]).toBe("s3#1");
    expect(ids).not.toContain("s1#1");
  });
});

describe("figures the session's own commands printed", () => {
  /** A write-up of a simulation: four printed results and one sourced price. */
  function writeup(): string {
    const path = join(laxDir, `writeup-${passes.seq++}.md`);
    writeFileSync(path, "# Result\nDrift was 1.070701 s.\n# Flight\nFlight took 0.119369 s.\n# Gain\nGain was 46.55 us.\n# Photons\nWe saw 15,644 photons.\n# Cost\nThe laser costs $4,350.\n");
    return path;
  }

  it("a routine check leaves them out and checks the rest; a check the user asks for covers them", async () => {
    const path = writeup();
    recordCommandNumbers("chat-sim", "drift -1.070701 flight 0.11936937 gain 46.5501 photons 15644");
    const routine = await planFigureCheck([path], "routine", "chat-sim");
    expect(routine.computed).toBe(4);
    expect(routine.batches.flatMap((b) => b.listed.map((l) => l.figure.value))).toEqual(["$4,350"]);
    const all = await planFigureCheck([path], "all", "chat-sim");
    expect(all.batches.flatMap((b) => b.listed)).toHaveLength(5);
  });

  // Live 2026-12-20: what a command printed is known only in memory, to the
  // session that ran it, so after a restart (or in the chat an agent reports
  // to) the same figures were sent out again, thirty-five write-ups of them.
  it("another session, or the same one after a restart, leaves them out too", async () => {
    const path = writeup();
    recordCommandNumbers("agent-sim", "drift -1.070701 flight 0.11936937 gain 46.5501 photons 15644");
    await planFigureCheck([path], "routine", "agent-sim");
    _resetCommandNumbersForTests();
    for (const session of ["agent-sim", "the-chat-it-reports-to"]) {
      const again = await planFigureCheck([path], "routine", session);
      expect(again.computed).toBe(4);
      expect(again.batches.flatMap((b) => b.listed.map((l) => l.figure.value))).toEqual(["$4,350"]);
    }
    expect([...figureLedger(path).values()].filter((r) => r === "computed")).toHaveLength(4);
  });

  it("a computed figure on record is not counted as checked", async () => {
    const path = writeup();
    recordCommandNumbers("chat-cov", "drift -1.070701 flight 0.11936937 gain 46.5501 photons 15644");
    expect(await startFigureCheck({ parentOp, sessionId: "chat-cov", deliverables: [path] } as never)).toBe(true);
    const [pass] = passes.submitted;
    expect(await figureBatchEnded(pass.id, verdictFor(pass.figures!))).toMatchObject({ coverage: { checked: 1, total: 5, computed: 4 } });
  });

  it("the file changing drops its computed record with the rest", async () => {
    const path = writeup();
    recordCommandNumbers("chat-edit", "drift -1.070701 flight 0.11936937 gain 46.5501 photons 15644");
    await planFigureCheck([path], "routine", "chat-edit");
    writeFileSync(path, "# Result\nDrift was 1.070701 s, re-run.\n");
    expect(figureLedger(path).size).toBe(0);
  });

  it("a write-up of nothing but computed figures starts no pass, and its note says where they came from", async () => {
    const path = join(laxDir, `sim-only-${passes.seq++}.md`);
    writeFileSync(path, "# Result\nDrift was 1.070701 s and flight 0.119369 s.\n");
    recordCommandNumbers("chat-sim2", "-1.070701 0.11936937");
    expect(await startFigureCheck({ parentOp, sessionId: "chat-sim2", deliverables: [path] } as never)).toBe(true);
    expect(passes.submitted).toEqual([]);
    expect(lastFigureCheckText("chat-sim2")).toBe("2 figures came from the run's own calculations: no outside source to check them against.");
  });
});

describe("the check's share of the session's spend", () => {
  it("a routine check is held once checking has cost half the work; one the user asks for still runs", async () => {
    const path = report(10);
    trackUsage("chat-spent", "gpt-6.3-astra", "openai", 1_000_000, 0);
    trackUsage("chat-spent", "gpt-6.3-astra", "openai", 500_000, 0, undefined, undefined, undefined, "figures-check");
    expect(await startFigureCheck({ parentOp, sessionId: "chat-spent", deliverables: [path] } as never)).toBe(true);
    expect(passes.submitted).toEqual([]);
    expect(lastFigureCheckText("chat-spent")).toMatch(/^Didn't check the figures: checking this chat's work has already cost half as much as the work itself\. Ask me to check them\.$/);
    expect(await startFigureCheck({ parentOp, sessionId: "chat-spent", deliverables: [path], scope: "all" } as never)).toBe(true);
    expect(passes.submitted.length).toBeGreaterThan(0);
  });
});

describe("a run of several passes", () => {
  it("runs three passes at a time and settles once, with how much was covered", async () => {
    const path = report(40);
    expect(await startFigureCheck({ parentOp, sessionId: "s-run", deliverables: [path], scope: "all" })).toBe(true);
    expect(passes.submitted).toHaveLength(3); // of 7
    let outcome: unknown = "pending";
    for (let i = 0; i < 7; i++) {
      const pass = passes.submitted[i];
      outcome = await figureBatchEnded(pass.id, verdictFor(pass.figures!, "yes", i === 2 ? { [Number(pass.figures![0].match(/^#(\d+)/)![1])]: "no" } : {}));
      if (i < 6) expect(outcome).toBe("pending");
    }
    expect(passes.submitted).toHaveLength(7);
    expect(outcome).toEqual(expect.objectContaining({
      verdict: "DISCREPANCIES", checked: 40, mismatched: 1, coverage: { checked: 40, total: 40 },
      discrepantOpId: passes.submitted[2].id, discrepantFiles: [path],
    }));
    const ledger = figureLedger(path);
    expect(ledger.size).toBe(40);
    expect([...ledger.values()].filter((ok) => !ok)).toHaveLength(1);
  });

  it("a figure marked unverified settles nothing, and the note counts it apart", async () => {
    const path = report(5);
    await startFigureCheck({ parentOp, sessionId: "s-partial", deliverables: [path] });
    const [pass] = passes.submitted;
    const outcome = await figureBatchEnded(pass.id, verdictFor(pass.figures!, "yes", { 1: "unverified", 2: "unverified" }));
    expect(outcome).toEqual(expect.objectContaining({ verdict: "CONFIRMED", checked: 3, coverage: { checked: 3, total: 5, unverified: 2 } }));
  });

  // Live 2026-12-11: a plan's own targets (30 tasks, 300-line diffs) went out,
  // eight of nine came back "unverified", and the note said "Checked 1 of 13
  // figures … they match". The rest does not send them out again.
  it("the rest skips a figure found to have no source; all takes it again", async () => {
    const path = report(10);
    recordCheckedFigures(path, new Map<string, boolean | "unverified">([["s1#1", true], ["s2#1", "unverified"], ["s3#1", "unverified"]]));
    const rest = (await planFigureCheck([path], "rest")).batches.flatMap((b) => b.listed.map((l) => l.figure.id));
    expect(rest).toHaveLength(7);
    expect(rest).not.toContain("s2#1");
    expect((await planFigureCheck([path], "all")).batches.flatMap((b) => b.listed)).toHaveLength(10);
  });

  it("an unverified answer never overwrites a figure that did not match", () => {
    const path = report(3);
    recordCheckedFigures(path, new Map([["s1#1", false]]));
    recordCheckedFigures(path, new Map<string, boolean | "unverified">([["s1#1", "unverified"], ["s2#1", "unverified"]]));
    expect(figureLedger(path)).toEqual(new Map<string, boolean | "unverified">([["s1#1", false], ["s2#1", "unverified"]]));
  });

  // Live 2026-11-25: a deck a correction had corrupted could not be listed, its
  // one pass could not open it and wrote a table of "unverified" rows, and the
  // note said "Checked 59 figures … they match".
  it("a pass over an unlisted file that could not check it counts nothing and is not a match", async () => {
    const broken = join(laxDir, "broken.pptx");
    writeFileSync(broken, "PK not really a deck");
    await startFigureCheck({ parentOp, sessionId: "s-broken", deliverables: [broken] });
    const [pass] = passes.submitted;
    expect(pass.figures).toBeUndefined();
    const table = ["VERDICT: UNVERIFIABLE", "| value | deliverable says | source says | match? |", "|---|---|---|---|",
      "| wind share | ? | 10.3% | unverified |", "| solar share | ? | 7% | unverified |"].join("\n");
    const outcome = await figureBatchEnded(pass.id, table);
    expect(outcome).toEqual(expect.objectContaining({ verdict: "UNVERIFIABLE", checked: 0, mismatched: 0 }));
  });

  it("an op that is not part of a run is left to its caller", async () => {
    expect(await figureBatchEnded("op_elsewhere", "VERDICT: CONFIRMED")).toBe("not-a-run");
  });
});

describe("reading a pass's table", () => {
  it("by its # column, tolerant of the spellings models use", () => {
    const listed = [1, 2, 3, 4].map((n) => ({ n, path: "p", figure: { id: `f${n}`, where: "", value: "", context: "" } }));
    const table = ["| # | value | a | b | match? |", "|---|", "| #1 | x | 1 | 1 | ✅ |", "| **#2** | x | 1 | 2 | No |", "| 3 | x | 1 | ? | unverified |"].join("\n");
    const settled = settledFigures(table, listed);
    expect([...settled].map(([l, ok]) => [l.n, ok])).toEqual([[1, true], [2, false], [3, "unverified"]]);
  });

  // A figure the check could only measure differently was not found as the
  // deliverable states it: it is no mismatch for the correction to write in.
  it("records a `different measure` row as a figure with no source, never as a mismatch", () => {
    const listed = [1, 2].map((n) => ({ n, path: "p", figure: { id: `f${n}`, where: "", value: "", context: "" } }));
    const table = ["| # | value | a | b | match? |", "|---|", "| #1 | 18 | ~18 in the bundle | 37 in the source | different measure |", "| #2 | x | 1 | 2 | no (different measure) |"].join("\n");
    expect([...settledFigures(table, listed)].map(([l, ok]) => [l.n, ok])).toEqual([[1, "unverified"], [2, "unverified"]]);
  });
});

// A pass that fails ends its run: the next queued pass would meet the same
// spent rate limit. Before this, each failure started the next pass at once,
// three at a time, which is how one turn submitted 7,079 passes (2026-12-18).
describe("a pass that fails", () => {
  it("ends the run instead of starting the queued passes", async () => {
    const path = report(4000);
    expect(await startFigureCheck({ parentOp, sessionId: "s-fail", deliverables: [path], scope: "all" })).toBe(true);
    expect(passes.submitted).toHaveLength(3);
    const [first, second, third] = passes.submitted;
    expect(await figureBatchEnded(first.id, "", "failed")).toBe("pending");
    expect(passes.submitted).toHaveLength(3);
    await figureBatchEnded(second.id, "", "cancelled");
    const outcome = await figureBatchEnded(third.id, verdictFor(third.figures!));
    expect(passes.submitted).toHaveLength(3);
    expect(outcome).not.toBe("pending");
  });
});
