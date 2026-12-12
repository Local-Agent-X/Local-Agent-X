import { describe, expect, it } from "vitest";
import { detectCapOrTimeout, detectLoops, detectNoProgress, detectRepeatedCalls, stableStringify } from "./loop-detector.mjs";

const step = (index, calls = [], results = []) => ({ index, toolCalls: calls, results });
const call = (name, args) => ({ name, args });

describe("stableStringify", () => {
  it("ignores key order and parses JSON-string args", () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe(stableStringify({ a: 2, b: 1 }));
    expect(stableStringify('{"b":1,"a":2}')).toBe(stableStringify({ a: 2, b: 1 }));
    expect(stableStringify("plain")).toBe('"plain"');
  });
});

describe("detectRepeatedCalls", () => {
  it("flags the same tool with identical args three times", () => {
    const steps = [
      step(0, [call("read", { path: "a.ts" })]),
      step(1, [call("read", { path: "a.ts" })]),
      step(2, [call("read", '{"path":"a.ts"}')]),
    ];
    const events = detectRepeatedCalls(steps, { transcript: "t.json" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "repeated-call", tool: "read", count: 3, transcript: "t.json", steps: [0, 1, 2] });
  });

  it("does not flag two repeats or differing args", () => {
    const steps = [
      step(0, [call("read", { path: "a.ts" })]),
      step(1, [call("read", { path: "a.ts" })]),
      step(2, [call("read", { path: "b.ts" })]),
      step(3, [call("bash", { command: "ls" })]),
    ];
    expect(detectRepeatedCalls(steps)).toEqual([]);
  });

  it("honors a custom threshold", () => {
    const steps = [step(0, [call("x", {})]), step(1, [call("x", {})])];
    expect(detectRepeatedCalls(steps, { threshold: 2 })).toHaveLength(1);
  });
});

describe("detectNoProgress", () => {
  it("flags a streak of steps whose results add nothing new", () => {
    const steps = [
      step(0, [call("read", { p: 1 })], ["file body"]),
      step(1, [call("read", { p: 1 })], ["file body"]),
      step(2, [call("grep", { q: 1 })], ["  file   body "]),
      step(3, [call("read", { p: 1 })], ["file body"]),
      step(4, [call("read", { p: 1 })], ["file body"]),
      step(5, [], []),
    ];
    const events = detectNoProgress(steps, { window: 4, transcript: "t" });
    expect(events).toEqual([{ kind: "no-progress", count: 4, transcript: "t", steps: [1, 2, 3, 4] }]);
  });

  it("resets the streak when a fresh result arrives", () => {
    const steps = [
      step(0, [call("a", 1)], ["one"]),
      step(1, [call("a", 1)], ["one"]),
      step(2, [call("a", 1)], ["one"]),
      step(3, [call("b", 1)], ["two"]),
      step(4, [call("a", 1)], ["one"]),
      step(5, [call("a", 1)], ["one"]),
    ];
    expect(detectNoProgress(steps, { window: 3 })).toEqual([]);
  });

  it("counts text-only middle steps as no progress but not the final answer", () => {
    const steps = [step(0, [call("a", 1)], ["one"]), step(1), step(2), step(3)];
    expect(detectNoProgress(steps, { window: 2 })).toEqual([{ kind: "no-progress", count: 2, transcript: null, steps: [1, 2] }]);
    expect(detectNoProgress([step(0, [call("a", 1)], ["one"]), step(1)], { window: 1 })).toEqual([]);
  });
});

describe("detectCapOrTimeout", () => {
  it("flags the iteration cap and timeouts", () => {
    expect(detectCapOrTimeout({ stopReason: "max_iterations" }, { transcript: "t", stepCount: 5 }))
      .toEqual([{ kind: "iteration-cap", transcript: "t", steps: [4] }]);
    expect(detectCapOrTimeout({ err: "timeout 240000ms" })[0]).toMatchObject({ kind: "timeout", detail: "timeout 240000ms" });
    expect(detectCapOrTimeout({ timedOut: true })[0].kind).toBe("timeout");
  });

  it("is quiet on a normal finish", () => {
    expect(detectCapOrTimeout({ stopReason: "end_turn", err: "" })).toEqual([]);
  });
});

describe("detectLoops", () => {
  it("combines every detector and tags each event with the transcript", () => {
    const steps = [0, 1, 2, 3].map((i) => step(i, [call("read", { p: 1 })], ["same"]));
    const events = detectLoops(steps, { iterationCap: true }, { transcript: "/x/op-turns", noProgressWindow: 3 });
    expect(events.map((e) => e.kind).sort()).toEqual(["iteration-cap", "no-progress", "repeated-call"]);
    for (const e of events) expect(e.transcript).toBe("/x/op-turns");
  });
});
