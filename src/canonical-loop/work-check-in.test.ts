/**
 * A worker is found stuck by its tree, not by a clock: every CHECK_IN_TURNS
 * turns the work root is fingerprinted, and STUCK_AFTER check-ins in a row
 * with nothing changed on disk stop the op. A change resets the count; a
 * root the fingerprint cannot read, an op with no root, and the interactive
 * lane are never judged here. The fingerprint is a seam (the loop spawns
 * nothing); agency/work-tree-fingerprint.test.ts proves the git one.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { Op } from "../ops/types.js";
import { CHECK_IN_TURNS, STUCK_AFTER, evaluateWorkCheckIn, registerWorkTreeFingerprint } from "./work-check-in.js";
import { clearMiddlewareStateForOp } from "./middlewares/state.js";

const repo = "C:/w/project";
const plain = "C:/w/not-a-repo";

let seq = 0;
function op(lane: Op["lane"], workRoot?: string, editsFiles = true): Op {
  const id = `op-check-in-${++seq}`;
  return { id, lane, contextPack: { routing: { lane, ...(workRoot ? { workRoot, ...(editsFiles ? { editsFiles } : {}) } : {}) } } } as unknown as Op;
}

beforeEach(() => { seq += 100; });

describe("evaluateWorkCheckIn", () => {
  it("stops a worker whose tree has not changed across STUCK_AFTER check-ins, with its committed turns intact", async () => {
    const o = op("agent", repo);
    const fingerprint = async () => "same";
    let decision = await evaluateWorkCheckIn(o, 0, fingerprint);
    for (let turn = 1; turn <= CHECK_IN_TURNS * (STUCK_AFTER + 1); turn++) {
      decision = await evaluateWorkCheckIn(o, turn, fingerprint);
      if (decision.stop) {
        expect(turn).toBe(CHECK_IN_TURNS * (STUCK_AFTER + 1));
        break;
      }
    }
    expect(decision).toMatchObject({ stop: true, reason: "no-change-on-disk" });
    expect(decision.detail).toContain(repo);
    clearMiddlewareStateForOp(o.id);
  });

  // A reviewer's work is reading: an unchanged tree is what a review leaves.
  it("never stops a run with no tool that edits files, such as a reviewer in its worktree", async () => {
    const reviewer = op("agent", repo, false);
    const fingerprint = async () => "same";
    for (let turn = 1; turn <= CHECK_IN_TURNS * (STUCK_AFTER + 2); turn++) {
      expect((await evaluateWorkCheckIn(reviewer, turn, fingerprint)).stop).toBe(false);
    }
    clearMiddlewareStateForOp(reviewer.id);
  });

  it("a change on disk between check-ins resets the count", async () => {
    const o = op("build", repo);
    let value = "v1";
    const fingerprint = async () => value;
    for (let turn = 1; turn <= CHECK_IN_TURNS * STUCK_AFTER; turn++) {
      if (turn === CHECK_IN_TURNS * STUCK_AFTER - 1) value = "v2";
      expect((await evaluateWorkCheckIn(o, turn, fingerprint)).stop).toBe(false);
    }
    clearMiddlewareStateForOp(o.id);
  });

  it("judges only at check-in turns, and never an op without a root, an interactive op, or a non-git root", async () => {
    const stuck = async () => "same";
    const withRoot = op("agent", repo);
    expect((await evaluateWorkCheckIn(withRoot, CHECK_IN_TURNS + 1, stuck)).stop).toBe(false);
    expect((await evaluateWorkCheckIn(op("agent"), CHECK_IN_TURNS * 10, stuck)).stop).toBe(false);
    expect((await evaluateWorkCheckIn(op("interactive", repo), CHECK_IN_TURNS * 10, stuck)).stop).toBe(false);
    const offGit = op("agent", plain);
    const unreadable = async (root: string) => (root === plain ? null : "same");
    for (let n = 1; n <= STUCK_AFTER + 2; n++) expect((await evaluateWorkCheckIn(offGit, CHECK_IN_TURNS * n, unreadable)).stop).toBe(false);
    clearMiddlewareStateForOp(withRoot.id);
  });

  it("reads unknown until the server registers a fingerprint, then uses it", async () => {
    const o = op("agent", repo);
    registerWorkTreeFingerprint(null);
    expect((await evaluateWorkCheckIn(o, CHECK_IN_TURNS)).stop).toBe(false);
    registerWorkTreeFingerprint(async () => "same");
    try {
      let decision = await evaluateWorkCheckIn(o, CHECK_IN_TURNS);
      for (let n = 2; n <= STUCK_AFTER + 1; n++) decision = await evaluateWorkCheckIn(o, CHECK_IN_TURNS * n);
      expect(decision.stop).toBe(true);
    } finally {
      registerWorkTreeFingerprint(null);
      clearMiddlewareStateForOp(o.id);
    }
  });
});
