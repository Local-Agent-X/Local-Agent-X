import { describe, expect, it } from "vitest";
import { diffResults } from "./diff.mjs";

const r = (over) => ({ harness: "lax:qwen4", task: "t1", pass: true, falseDone: false, timeout: false, loopEvents: [], toolCalls: 10, wallSecs: 60, ...over });

describe("diffResults", () => {
  it("flags pass -> fail, new false-done, new timeout and new loop events as regressions", () => {
    const d = diffResults({ file: "a.json", rows: [r()] }, { rows: [r({ pass: false, falseDone: true, timeout: true, loopEvents: [{ kind: "timeout" }] })] });
    expect(d.against).toBe("a.json");
    expect(d.regressions).toBe(1);
    expect(d.changes[0].notes).toEqual(["pass -> fail", "new false-done", "new timeout", "loop events 0 -> 1"]);
  });

  it("reports an improvement without calling it a regression", () => {
    const d = diffResults({ rows: [r({ pass: false })] }, { rows: [r()] });
    expect(d).toMatchObject({ regressions: 0, changes: [{ regression: false, notes: ["fail -> pass"] }] });
  });

  it("flags large cost growth but ignores small noise", () => {
    expect(diffResults({ rows: [r()] }, { rows: [r({ toolCalls: 12, wallSecs: 80 })] }).changes).toEqual([]);
    expect(diffResults({ rows: [r()] }, { rows: [r({ toolCalls: 20, wallSecs: 120 })] }).changes[0].notes)
      .toEqual(["tool calls 10 -> 20", "wall 60s -> 120s"]);
  });

  it("skips rows that did not run on either side and handles no previous file", () => {
    expect(diffResults({ rows: [{ harness: "lax:qwen4", task: "t1", status: "skipped" }] }, { rows: [r()] }).changes).toEqual([]);
    expect(diffResults(null, { rows: [r()] })).toEqual({ against: null, regressions: 0, changes: [] });
  });
});
