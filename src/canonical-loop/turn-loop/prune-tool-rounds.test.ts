/**
 * Inside one op, older rounds' tool output leaves the model's view in batches,
 * and the rows before the pinned boundary never change between batches — that
 * is what keeps a local runtime from re-reading the whole view every turn.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { CanonicalMessage } from "../contract-types.js";
import { isElidedToolResult } from "../../harness-text.js";
import { PRUNE_KEEP_TOOL_ROUNDS } from "../../context-manager/compaction-policy.js";
import { estimateTokens } from "../../context-manager/token-estimation.js";
import { _resetPrunedBoundaries, keepBoundary, pruneToolRounds } from "./prune-tool-rounds.js";

const BIG = 20_000; // chars per result: ~5.7k tokens a round

/** One user task, then `rounds` read rounds; round i's output is `size` chars. */
function op(rounds: number, size = BIG): CanonicalMessage[] {
  const rows: CanonicalMessage[] = [{ messageId: "u0", role: "user", content: { text: "port the parser to rust" } }];
  for (let i = 0; i < rounds; i++) {
    rows.push({ messageId: `a${i}`, role: "assistant", content: { text: `step ${i}`, toolCalls: [{ id: `c${i}`, name: "read", arguments: `{"path":"f${i}.ts"}` }] } });
    rows.push({ messageId: `t${i}`, role: "tool_result", content: { toolCallId: `c${i}`, result: `[ok]\n${"x".repeat(size)}`, status: "ok" } });
  }
  return rows;
}

const resultOf = (m: CanonicalMessage) => String((m.content as { result: unknown }).result);
const stubbed = (rows: CanonicalMessage[]) => rows.filter((m) => m.role === "tool_result" && isElidedToolResult(resultOf(m))).map((m) => m.messageId);
const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `t${from + i}`);
/** What the results in `rows` cost to send, in the prune's own estimate. */
const resultTokens = (rows: CanonicalMessage[]) =>
  rows.filter((m) => m.role === "tool_result" && !isElidedToolResult(resultOf(m))).reduce((sum, m) => sum + estimateTokens(resultOf(m)), 0);

beforeEach(() => _resetPrunedBoundaries());

describe("pruneToolRounds", () => {
  it("stubs output older than the newest rounds and keeps every user and assistant row verbatim", () => {
    const rows = op(13); // 7 old rounds: more than the 6 kept ones leave to be read again
    const out = pruneToolRounds(rows, "op1");
    expect(out.changed).toBe(true);
    expect(out.batchTaken).toBe(true);
    expect(stubbed(out.messages)).toEqual(ids(0, 7));
    // The last stubbed row: stable until the next batch, a cache frontier.
    expect(out.frontierMessageId).toBe("t6");
    expect(resultOf(out.messages[2])).toBe("[earlier tool result elided — read, 20005 chars. The file or command is still there to read or run again.]");
    expect(out.messages.filter((m) => m.role !== "tool_result")).toEqual(rows.filter((m) => m.role !== "tool_result"));
    expect((out.messages[2].content as { status: string }).status).toBe("ok");
  });

  it("leaves a view alone while what it would take out is under the batch floor", () => {
    const out = pruneToolRounds(op(PRUNE_KEEP_TOOL_ROUNDS + 2), "op1"); // 2 old rounds, ~11k tokens
    expect(out.changed).toBe(false);
  });

  // Past the floor is not enough: a batch changes rows mid-view, so everything
  // it leaves is read again by a provider that caches by prefix.
  it("takes no batch that leaves more to be read again than it takes out", () => {
    const out = pruneToolRounds(op(10), "op1"); // 4 old rounds (~23k) against 6 kept (~34k)
    expect(out.changed).toBe(false);
    expect(out.batchTaken).toBe(false);
  });

  it("holds the boundary between batches, so the rows before it are identical turn to turn", () => {
    const first = pruneToolRounds(op(13), "op1").messages;
    const next = pruneToolRounds(op(14), "op1").messages;
    expect(stubbed(next)).toEqual(ids(0, 7));
    expect(next.slice(0, first.length)).toEqual(first);
    // Three rounds past the boundary clear the floor, and still leave twice
    // what they would take out.
    expect(stubbed(pruneToolRounds(op(16), "op1").messages)).toEqual(ids(0, 7));
    const later = pruneToolRounds(op(20), "op1"); // seven rounds past it: more out than is left
    expect(later.batchTaken).toBe(true);
    expect(stubbed(later.messages)).toEqual(ids(0, 14));
  });

  // The 2026-12-24 worker: every round read a few large files, so each new
  // round pushed one old round past the kept ones. Under the floor alone that
  // was a batch a round, each rewriting everything it kept.
  it("over a long loop, every batch takes out at least as much as it leaves, and none follows the last within the kept rounds", () => {
    const batches: number[] = [];
    for (let rounds = 1; rounds <= 60; rounds++) {
      const rows = op(rounds, 60_000); // ~17k tokens a round: one old round clears the floor
      const held = pruneToolRounds(rows, "op-loop", () => false).messages; // the boundary as it is pinned
      const out = pruneToolRounds(rows, "op-loop");
      if (!out.batchTaken) continue;
      const left = resultTokens(out.messages);
      expect(resultTokens(held) - left, `round ${rounds}`).toBeGreaterThanOrEqual(left);
      batches.push(rounds);
    }
    expect(batches.length).toBeGreaterThan(2);
    for (let i = 1; i < batches.length; i++) expect(batches[i] - batches[i - 1]).toBeGreaterThanOrEqual(PRUNE_KEEP_TOOL_ROUNDS);
  });

  it("takes no batch while the caller says the view is not full enough", () => {
    const out = pruneToolRounds(op(13), "op1", () => false);
    expect(out.changed).toBe(false);
    expect(out.frontierMessageId).toBeUndefined();
  });

  it("asks about the view with the pinned boundary applied, and keeps that boundary when the answer is no", () => {
    pruneToolRounds(op(13), "op1");
    let asked: CanonicalMessage[] = [];
    const out = pruneToolRounds(op(20), "op1", (view) => { asked = view; return false; });
    expect(stubbed(asked)).toEqual(ids(0, 7));
    expect(stubbed(out.messages)).toEqual(ids(0, 7));
  });

  // Rows the op's summary covers are not in the view: stubbing them takes
  // nothing out, so they count toward no batch.
  it("counts only rows still in the view toward a batch", () => {
    const rows = op(13);
    const firstInView = rows.findIndex((m) => m.messageId === "a5"); // t0..t4 are summarized away
    expect(pruneToolRounds(rows, "op1", undefined, firstInView).batchTaken).toBe(false); // t5, t6: ~11k
  });

  it("keeps a short result whole: an error line says more than its stub would", () => {
    const out = pruneToolRounds(op(12, 400), "op1");
    expect(out.changed).toBe(false);
  });

  it("finds the newest rounds by their tool calls", () => {
    expect(keepBoundary(op(PRUNE_KEEP_TOOL_ROUNDS))).toBe(-1);
    expect(keepBoundary(op(PRUNE_KEEP_TOOL_ROUNDS + 1))).toBe(3); // a1, the second round's call
  });
});
