/**
 * Loop-detection guard tests — the nudge-only policy and the legit-repeat
 * safety that keep an interactive chat from either spinning forever (the grok
 * `ls workspace/apps/` loop) or hard-killing a turn the user actually wanted.
 */

import { describe, it, expect } from "vitest";
import { checkToolLoops, staleRepeatCalls, noteToolResults, createLoopState, EXACT_REPEAT_WARNINGS, NO_PROGRESS_LIMIT, NUDGE_CEILING, SPIRALABLE_TOOLS, type LoopState } from "./loop-detection.js";
import { discoveryNudge, searchKeyOf } from "./loop-discovery.js";
import { TOOLS, toolsWhere } from "../tool-registry.js";

type Call = { name: string; arguments: string };
const lsCall: Call = { name: "bash", arguments: JSON.stringify({ cmd: "ls workspace/apps/" }) };

// One agent turn: the guard runs before dispatch (afterModelCall), results are
// recorded after (afterToolExecution). Returns the guard verdict for that turn.
function turn(state: LoopState, calls: Call[], result: string, opts: Parameters<typeof checkToolLoops>[2]) {
  const verdict = checkToolLoops(calls, state, opts);
  noteToolResults(calls, state, calls.map(() => ({ content: result })));
  return verdict;
}

describe("checkToolLoops — redundant-search (same pattern, varied scope)", () => {
  const grep = (pattern: string, glob: string): Call =>
    ({ name: "grep", arguments: JSON.stringify({ pattern, glob }) });

  it("nudges when ONE search pattern is re-run past the limit, even as globs + results vary", () => {
    const state = createLoopState();
    let firstNudgeAt = -1;
    for (let i = 0; i < 8; i++) {
      // Varied glob (different call bytes → exact-repeat can't see it) + a UNIQUE
      // result each turn (novel → resets discovery + no-progress). Only the
      // pattern-keyed redundant-search detector can catch this.
      const v = turn(state, [grep("tailnet|Tailscale", `**/*.v${i}`)], `match-set-${i}`, { modelTier: "strong", nudgeOnly: true });
      if (v.nudge && firstNudgeAt < 0) firstNudgeAt = i + 1;
      expect(v.abort).toBe(false);
    }
    expect(firstNudgeAt).toBe(8); // REDUNDANT_SEARCH_LIMIT (strong)
  });

  it("does NOT fire across DIFFERENT patterns (legitimate distinct searches)", () => {
    const state = createLoopState();
    let nudged = false;
    for (let i = 0; i < 12; i++) {
      const v = turn(state, [grep(`distinct-term-${i}`, "**/*")], `r${i}`, { modelTier: "strong", nudgeOnly: true });
      if (v.nudge) nudged = true;
    }
    expect(nudged).toBe(false);
  });

  it("collapses reordered alternations to one search (tailnet|Tailscale == Tailscale|tailnet)", () => {
    const state = createLoopState();
    let firstNudgeAt = -1;
    const variants = ["tailnet|Tailscale", "Tailscale|tailnet", "tailnet|tailscale"];
    for (let i = 0; i < 8; i++) {
      const v = turn(state, [grep(variants[i % variants.length], `**/*.${i}`)], `m${i}`, { modelTier: "strong", nudgeOnly: true });
      if (v.nudge && firstNudgeAt < 0) firstNudgeAt = i + 1;
    }
    expect(firstNudgeAt).toBe(8);
  });

  it("weak models trip sooner", () => {
    const state = createLoopState();
    let firstNudgeAt = -1;
    for (let i = 0; i < 5; i++) {
      const v = turn(state, [grep("foo", `**/*.${i}`)], `res-${i}`, { modelTier: "weak", nudgeOnly: true });
      if (v.nudge && firstNudgeAt < 0) firstNudgeAt = i + 1;
    }
    expect(firstNudgeAt).toBe(5); // REDUNDANT_SEARCH_LIMIT_WEAK
  });
});

describe("checkToolLoops — exact-repeat", () => {
  it("interactive (nudgeOnly): a same-call/same-result spin is nudged, never aborted", () => {
    const state = createLoopState();
    let nudged = false, aborted = false;
    for (let i = 0; i < 6; i++) {
      const v = turn(state, [lsCall], "identical-output", { modelTier: "strong", nudgeOnly: true });
      if (v.nudge) nudged = true;
      if (v.abort) aborted = true;
    }
    expect(aborted).toBe(false);
    expect(nudged).toBe(true);
  });

  it("worker (default): the same spin hard-aborts", () => {
    const state = createLoopState();
    let aborted = false;
    for (let i = 0; i < 6 && !aborted; i++) {
      aborted = turn(state, [lsCall], "identical-output", { modelTier: "strong" }).abort;
    }
    expect(aborted).toBe(true);
  });

  it("a repeated call whose result CHANGES each time is never flagged (legit repeat)", () => {
    const state = createLoopState();
    let flagged = false;
    for (let i = 0; i < 8; i++) {
      const v = turn(state, [lsCall], "output-" + i, { modelTier: "strong" });
      if (v.abort || v.nudge) flagged = true;
    }
    expect(flagged).toBe(false);
  });

  it("worker pivot mode arms only after completed unchanged results and never returns a terminal verdict", () => {
    const state = createLoopState();
    for (let i = 0; i < 3; i++) {
      const verdict = checkToolLoops([lsCall], state, { modelTier: "strong", deferWorkerPivot: true });
      expect(verdict).toEqual({ abort: false, nudge: null });
      const observation = noteToolResults([lsCall], state, [{ content: "identical-output", status: "ok" }], {
        modelTier: "strong",
        armWorkerPivot: true,
      });
      if (i < 2) expect(observation.pendingPivot).toBeNull();
    }
    expect(state.pendingStrategyPivot).toBe("exact-repeat");
  });

  it("novel evidence and successful mutations clear an armed worker pivot", () => {
    const state = createLoopState();
    state.pendingStrategyPivot = "no-progress";
    noteToolResults([lsCall], state, [{ content: "fresh-output", status: "ok" }], {
      modelTier: "strong",
      armWorkerPivot: true,
    });
    expect(state.pendingStrategyPivot).toBeNull();

    state.pendingStrategyPivot = "exact-repeat";
    const write = { name: "write", arguments: JSON.stringify({ path: "x", content: "y" }) };
    checkToolLoops([write], state, { modelTier: "strong", deferWorkerPivot: true });
    noteToolResults([write], state, [{ content: "ok", status: "ok" }], {
      modelTier: "strong",
      armWorkerPivot: true,
    });
    expect(state.pendingStrategyPivot).toBeNull();
  });

  it("distinct blocked, declined, error, and cancelled payloads never count as novel progress", () => {
    const state = createLoopState();
    const statuses = ["blocked", "declined", "error", "cancelled"];
    for (let i = 0; i < NO_PROGRESS_LIMIT; i++) {
      const call = { name: "bash", arguments: JSON.stringify({ cmd: `probe-${i}` }) };
      expect(checkToolLoops([call], state, { modelTier: "strong", deferWorkerPivot: true }).abort).toBe(false);
      const observation = noteToolResults([call], state, [{ content: `failure-${i}`, status: statuses[i % statuses.length] }], {
        modelTier: "strong",
        armWorkerPivot: true,
      });
      expect(observation.novel).toBe(false);
    }
    expect(state.seenResultSigs.size).toBe(0);
    expect(state.pendingStrategyPivot).toBe("no-progress");
  });

  it("repeated identical successful mutations arm exact-repeat", () => {
    const state = createLoopState();
    const call = { name: "write", arguments: JSON.stringify({ path: "same", content: "same" }) };
    for (let i = 0; i < 3; i++) {
      checkToolLoops([call], state, { modelTier: "strong", deferWorkerPivot: true });
      noteToolResults([call], state, [{ content: "written", status: "ok" }], {
        modelTier: "strong",
        armWorkerPivot: true,
      });
    }
    expect(staleRepeatCalls([call], state)).toEqual([0]);
    expect(state.pendingStrategyPivot).toBe("exact-repeat");
  });

  it("never withholds a step-list call: advancing the plan twice is two steps, not a repeat", () => {
    const state = createLoopState();
    for (const name of ["update_plan", "task_update", "wrap_up"]) {
      const call = { name, arguments: JSON.stringify({ advance: true }) };
      noteToolResults([call], state, [{ content: "ok", status: "ok" }], { armWorkerPivot: true });
      expect(staleRepeatCalls([call], state), name).toEqual([]);
    }
    const write = { name: "write", arguments: JSON.stringify({ path: "a", content: "b" }) };
    noteToolResults([write], state, [{ content: "ok", status: "ok" }], { armWorkerPivot: true });
    expect(staleRepeatCalls([write], state)).toEqual([0]);
  });

  it("advancing the step list again after read-only work arms no mutation-repeat pivot", () => {
    // field-agent-2, 2026-12-14: a read-only reviewer advanced its list at
    // turns 12 and 19 and was told both times it was repeating a stalled change.
    const state = createLoopState();
    const advance = { name: "update_plan", arguments: JSON.stringify({ items: [], advance: true }) };
    const opts = { modelTier: "strong" as const, armWorkerPivot: true };
    checkToolLoops([advance], state, { modelTier: "strong", deferWorkerPivot: true });
    noteToolResults([advance], state, [{ content: "Steps: 1 of 3 done", status: "ok" }], opts);
    const probe = { name: "read", arguments: JSON.stringify({ path: "a.js" }) };
    checkToolLoops([probe], state, { modelTier: "strong", deferWorkerPivot: true });
    noteToolResults([probe], state, [{ content: "file a", status: "ok" }], opts);
    checkToolLoops([advance], state, { modelTier: "strong", deferWorkerPivot: true });
    const seen = noteToolResults([advance], state, [{ content: "Steps: 2 of 3 done", status: "ok" }], opts);
    expect(seen.pendingPivot).toBeNull();
    expect(state.pendingStrategyPivot).toBeNull();
  });

  it("successful mutation batches with different arguments remain progress", () => {
    const state = createLoopState();
    for (let i = 0; i < 20; i++) {
      const call = { name: "write", arguments: JSON.stringify({ path: `file-${i}`, content: "same" }) };
      checkToolLoops([call], state, { modelTier: "weak", deferWorkerPivot: true });
      const observation = noteToolResults([call], state, [{ content: "written", status: "ok" }], {
        modelTier: "weak",
        armWorkerPivot: true,
      });
      expect(observation.successfulMutation).toBe(true);
      expect(observation.pendingPivot).toBeNull();
    }
  });

  it("blocks same committing args before changing IDs can trigger another side effect", () => {
    const state = createLoopState();
    const first = {
      name: "calendar_create_event",
      arguments: JSON.stringify({ title: "Review", when: "tomorrow", attendees: ["a@example.com"] }),
    };
    checkToolLoops([first], state, { modelTier: "strong", deferWorkerPivot: true });
    noteToolResults([first], state, [{ content: "created-id-1", status: "ok" }], {
      modelTier: "strong",
      armWorkerPivot: true,
    });
    expect(state.seenResultSigs.size).toBe(0);
    for (let id = 2; id <= 8; id++) {
      const reordered = {
        name: "calendar_create_event",
        arguments: JSON.stringify({ attendees: ["a@example.com"], when: "tomorrow", title: "Review" }),
      };
      expect(staleRepeatCalls([reordered], state), `created-id-${id}`).toEqual([0]);
    }
  });

  // Shop Helper, 2026-11-28: a worker settling versions put firebase.json back
  // to its first contents. An exact repeat of a write that had succeeded, and
  // needed, because the file had been changed in between.
  it("a call made again after something else changed is not a stale repeat", () => {
    const state = createLoopState();
    const land = (...calls: Array<{ name: string; arguments: string }>) =>
      noteToolResults(calls, state, calls.map(() => ({ content: "ok", status: "ok" })), { modelTier: "strong", armWorkerPivot: true });
    const write = (path: string, content: string) => ({ name: "write", arguments: JSON.stringify({ path, content }) });
    const first = write("firebase.json", "ports A");
    const other = write("tsconfig.json", "{}");

    land(first, other);
    expect(staleRepeatCalls([first, other], state)).toEqual([0, 1]);

    land(write("firebase.json", "ports B"));
    expect(staleRepeatCalls([first, other], state)).toEqual([]);
    // Putting the first version back counts as a change of its own.
    expect(land(first).successfulMutation).toBe(true);
    expect(staleRepeatCalls([first], state)).toEqual([0]);
    expect(staleRepeatCalls([write("firebase.json", "ports B")], state)).toEqual([]);
  });

  it("names only the stale calls of a mixed batch", () => {
    const state = createLoopState();
    const done = { name: "write", arguments: JSON.stringify({ path: "a.ts", content: "x" }) };
    noteToolResults([done], state, [{ content: "ok", status: "ok" }], { modelTier: "strong", armWorkerPivot: true });
    const fresh = { name: "write", arguments: JSON.stringify({ path: "b.ts", content: "y" }) };
    const read = { name: "read", arguments: JSON.stringify({ path: "a.ts" }) };
    expect(staleRepeatCalls([fresh, done, read], state)).toEqual([1]);
  });
});

describe("checkToolLoops — no-progress (result-delta, not tool-identity)", () => {
  // Varied args so exact-repeat can't fire (key changes every turn) and bash
  // isn't a discovery tool — so ONLY the no-progress path is under test. The
  // RESULT is what decides progress now, not the tool's class.
  const ROOM = NO_PROGRESS_LIMIT + 5; // absorb the detector's one-turn lag
  const bashTurn = (state: LoopState, i: number, result: string, opts: Parameters<typeof checkToolLoops>[2]) =>
    turn(state, [{ name: "bash", arguments: JSON.stringify({ cmd: "diag " + i }) }], result, opts);

  it("bash-spin with UNCHANGING results hard-aborts (the git-status loop)", () => {
    const state = createLoopState();
    let aborted = false;
    for (let i = 0; i < ROOM && !aborted; i++) {
      aborted = bashTurn(state, i, "nothing to commit, working tree clean", { modelTier: "strong" }).abort;
    }
    expect(aborted).toBe(true);
  });

  it("interactive (nudgeOnly): the same spin is nudged, never aborted", () => {
    const state = createLoopState();
    let nudged = false, aborted = false;
    for (let i = 0; i < ROOM; i++) {
      const v = bashTurn(state, i, "no change", { modelTier: "strong", nudgeOnly: true });
      if (v.nudge) nudged = true;
      if (v.abort) aborted = true;
    }
    expect(aborted).toBe(false);
    expect(nudged).toBe(true);
  });

  it("research liveness: bash/fetch returning NEW results each turn never aborts", () => {
    const state = createLoopState();
    let flagged = false;
    for (let i = 0; i < ROOM * 2; i++) {
      const v = turn(state, [{ name: "web_fetch", arguments: JSON.stringify({ url: "p/" + i }) }], "page-content-" + i, { modelTier: "strong" });
      if (v.abort || v.nudge) flagged = true;
    }
    expect(flagged).toBe(false);
  });

  it("same-result spin across VARIED tools aborts (no tool repeats its key)", () => {
    const state = createLoopState();
    let aborted = false;
    for (let i = 0; i < ROOM && !aborted; i++) {
      // Alternate two different non-mutating, non-discovery tools; identical
      // result every turn → no new information enters → no progress.
      const call = i % 2 === 0
        ? { name: "bash", arguments: JSON.stringify({ cmd: "probe " + i }) }
        : { name: "web_fetch", arguments: JSON.stringify({ url: "u/" + i }) };
      aborted = turn(state, [call], "same-unchanged-state", { modelTier: "strong" }).abort;
    }
    expect(aborted).toBe(true);
  });

  it("no degradation: a constant-ack mutation (email_send) is never false-aborted", () => {
    const state = createLoopState();
    let flagged = false;
    for (let i = 0; i < ROOM * 2; i++) {
      // Real fire-and-forget side effects whose ack is a constant string —
      // the mutation floor must keep these from reading as a spin.
      const v = turn(state, [{ name: "email_send", arguments: JSON.stringify({ to: "user-" + i }) }], "[ok] sent", { modelTier: "strong" });
      if (v.abort || v.nudge) flagged = true;
    }
    expect(flagged).toBe(false);
  });
});

describe("checkToolLoops — discovery (result-delta)", () => {
  const ROOM = 16;
  const searchTurn = (state: LoopState, i: number, result: string) =>
    turn(state, [{ name: "web_search", arguments: JSON.stringify({ q: "query " + i }) }], result, { modelTier: "strong" });

  it("a discovery tool returning the SAME results spirals into a nudge", () => {
    const state = createLoopState();
    let nudged = false;
    for (let i = 0; i < ROOM; i++) {
      if (searchTurn(state, i, "no results found").nudge) nudged = true;
    }
    expect(nudged).toBe(true);
  });

  it("a discovery tool returning NEW results each call is never nudged", () => {
    const state = createLoopState();
    let nudged = false;
    for (let i = 0; i < ROOM; i++) {
      if (searchTurn(state, i, "fresh hits " + i).nudge) nudged = true;
    }
    expect(nudged).toBe(false);
  });
});

describe("checkToolLoops — interactive nudge ceiling (runaway backstop)", () => {
  // The interactive lane downgrades the hard aborts to nudges so a turn the
  // user wants is never killed. But a model that IGNORES every nudge used to be
  // re-nudged forever, bounded only by the 2h wall-clock. The lifetime ceiling
  // converts the nudge to an abort once the model has been warned past
  // NUDGE_CEILING times and is still looping.

  // The lifetime ceiling counts warnings about DIFFERENT things. A model that
  // loops on one call, is warned off it, and loops on the next gets the whole
  // generous window; one call repeated through its own warnings does not
  // (EXACT_REPEAT_WARNINGS, below).
  const spinOn = (state: LoopState, call: Call) => {
    for (let i = 0; i < 12; i++) {
      const v = turn(state, [call], "identical-output", { modelTier: "strong", nudgeOnly: true });
      if (v.abort || v.nudge) return v;
    }
    return { abort: false, nudge: null };
  };
  const callNo = (n: number): Call => ({ name: "bash", arguments: JSON.stringify({ cmd: `ls dir-${n}` }) });

  it("a model warned off one spin after another eventually hard-aborts in the interactive lane", () => {
    const state = createLoopState();
    let nudgesBeforeAbort = 0;
    let abortVerdict: ReturnType<typeof checkToolLoops> | null = null;
    for (let n = 0; n < 20 && !abortVerdict; n++) {
      const v = spinOn(state, callNo(n));
      if (v.abort) abortVerdict = v;
      else if (v.nudge) nudgesBeforeAbort++;
    }
    // It must have nudged repeatedly (giving the model many chances) THEN aborted.
    expect(abortVerdict?.abort).toBe(true);
    expect(nudgesBeforeAbort).toBe(NUDGE_CEILING);
    expect(abortVerdict?.nudge).toMatch(/you've been told you're looping/i);
  });

  it("stays within the generous window: no abort before the ceiling is exceeded", () => {
    const state = createLoopState();
    for (let n = 0; n < NUDGE_CEILING; n++) {
      const v = spinOn(state, callNo(n));
      expect(v.abort, `spin ${n}`).toBe(false);
      expect(v.nudge, `spin ${n}`).toBeTruthy();
    }
  });

  it("worker lane: the ceiling never escalates a discovery nudge (workers keep their own hard-abort path)", () => {
    const state = createLoopState();
    const searchCall = (i: number) => ({ name: "web_search", arguments: JSON.stringify({ q: "q" + i }) });
    let sawNudge = false;
    // 10 turns of an identical-result discovery loop: discovery nudges fire, but
    // the no-progress hard-abort (turn ~25) hasn't been reached yet — so within
    // this window a worker-lane verdict must never be an abort caused by the
    // interactive-only nudge ceiling.
    for (let i = 0; i < 10; i++) {
      const v = turn(state, [searchCall(i)], "no results", { modelTier: "strong" }); // nudgeOnly omitted = worker
      if (v.nudge) sawNudge = true;
      expect(v.abort).toBe(false);
    }
    expect(sawNudge).toBe(true);
  });
});

describe("SPIRALABLE_TOOLS fence — every discovery tool is read-only", () => {
  // The discovery set is each row's `loop.discovery` (no risk tier models
  // "discovery spin"). Fence it with the taxonomy so a mutating tool can never
  // be mistaken for a harmless lookup — that would let a real loop reset the
  // wrong counter.
  it("the set is the rows that declare it, and covers the lookups agents spin on", () => {
    expect([...SPIRALABLE_TOOLS]).toEqual(expect.arrayContaining(["read", "grep", "glob", "web_search", "op_status", "task_list"]));
  });

  it("no spiralable tool is mutating (risk ∈ {safe, network-read})", () => {
    for (const name of SPIRALABLE_TOOLS) {
      const risk = TOOLS[name]?.risk;
      expect(risk, `${name} must be in the policy table`).toBeDefined();
      expect(["safe", "network-read"], `${name} is risk=${risk}, not read-only`).toContain(risk);
    }
  });

  it("the fence is not vacuous — a write-class tool would fail it", () => {
    expect(["safe", "network-read"]).not.toContain(TOOLS["write"]?.risk);
  });

  it("a search key is read off the argument the row names, and only for a discovery tool", () => {
    expect(searchKeyOf("grep", JSON.stringify({ pattern: "B|A", path: "src" }))).toBe(searchKeyOf("grep", JSON.stringify({ pattern: "a|b" })));
    expect(searchKeyOf("web_search", JSON.stringify({ query: "Vite config" }))).toBe("web_search:vite config");
    expect(searchKeyOf("read", JSON.stringify({ path: "a" }))).toBeNull();
    const keyed = toolsWhere((row) => row.loop?.searchKey !== undefined);
    expect(keyed.sort()).toEqual(["grep", "web_search"]);
    for (const name of keyed) expect(SPIRALABLE_TOOLS.has(name), name).toBe(true);
  });

  it("a file-tool spin is pointed at the file tools that act; any other at the answer", () => {
    expect(discoveryNudge("grep", 8)).toContain("write/edit/bash");
    expect(discoveryNudge("op_status", 8)).not.toContain("write/edit/bash");
  });
});

// A build's lead, asked for a decision it had no tool to give, called one
// status tool 14 times on every ask until the lifetime ceiling ended the turn,
// re-sending its whole context each time (label-check-grok, 2026-11-26). Two
// warnings about one exact call are enough: a third identical call ends it.
describe("checkToolLoops — one identical call repeated through its warnings", () => {
  const statusCall: Call = { name: "build_plan_status", arguments: JSON.stringify({ project_dir: "C:/apps/x" }) };
  const spin = (state: LoopState, call: Call, tier: "weak" | "strong", limit = 60) => {
    const seen: string[] = [];
    for (let i = 0; i < limit; i++) {
      const v = turn(state, [call], "identical-output", { modelTier: tier, nudgeOnly: true });
      seen.push(v.abort ? "abort" : v.nudge ? "nudge" : "ok");
      if (v.abort) return { seen, verdict: v };
    }
    return { seen, verdict: null };
  };

  it.each(["weak", "strong"] as const)("%s tier: warned twice, then the turn ends, long before the lifetime ceiling", (tier) => {
    const { seen, verdict } = spin(createLoopState(), statusCall, tier);
    expect(seen.filter((s) => s === "nudge")).toHaveLength(EXACT_REPEAT_WARNINGS);
    expect(seen.at(-1)).toBe("abort");
    expect(seen.length).toBeLessThanOrEqual(10);
    expect(verdict?.nudge).toMatch(/ending the turn/);
    expect(verdict?.nudge).toContain("build_plan_status was called with identical arguments");
  });

  it("the count is per call: a different call in between starts it again", () => {
    const state = createLoopState();
    const first = spin(state, statusCall, "strong", 6);
    expect(first.seen).toContain("nudge");
    expect(first.seen).not.toContain("abort");
    turn(state, [lsCall], "something else", { modelTier: "strong", nudgeOnly: true });
    const again = spin(state, statusCall, "strong", 6);
    expect(again.seen).not.toContain("abort");
  });

  it("a poll whose result changes is never warned or ended, however often it repeats", () => {
    const state = createLoopState();
    for (let i = 0; i < 40; i++) {
      const v = checkToolLoops([statusCall], state, { modelTier: "weak", nudgeOnly: true });
      noteToolResults([statusCall], state, [{ content: `chunk ${i} building` }]);
      expect(v.abort, `call ${i}`).toBe(false);
      expect(v.nudge ?? "", `call ${i}`).not.toMatch(/identical arguments/);
    }
  });
});
