import { describe, it, expect } from "vitest";
import { OP_TYPE } from "../../ops/op-types.js";
import { makeCanonicalLoopContext } from "./ctx.test-helper.js";
import { runMiddlewarePhase } from "./host.js";
import { deliverableFirstMiddleware } from "./deliverable-first.js";
import { openStepsMiddleware } from "./open-steps.js";
import { prematureCompletionMiddleware } from "./premature-completion.js";
import type { CanonicalMiddleware } from "./types.js";

// Live 2026-11-25: the figures check's passes were told to "take committing
// action", to lay out a plan, and to write the .xlsx/.csv their brief mentions
// (it names the spreadsheet tool for reading one). A check ends with a verdict
// and nothing written by design; one pass spent its last turns on the nudges
// and ran out before its verdict.
const PUSH_TO_PRODUCE: CanonicalMiddleware[] = [
  prematureCompletionMiddleware, openStepsMiddleware, deliverableFirstMiddleware,
];

const opOf = (type: string) =>
  makeCanonicalLoopContext({ op: { id: `op-${type}`, type, lane: "background" } });

describe("the push-to-produce nudges leave answer-only checks alone", () => {
  it.each([OP_TYPE.verifyDeliverable, OP_TYPE.reviewPublish])("%s gets none of them", (type) => {
    for (const mw of PUSH_TO_PRODUCE) expect([mw.name, mw.when!(opOf(type))]).toEqual([mw.name, false]);
  });

  it.each([OP_TYPE.correctDeliverable, OP_TYPE.agentSpawn])("%s, which makes something, still gets them", (type) => {
    for (const mw of PUSH_TO_PRODUCE) expect([mw.name, mw.when!(opOf(type))]).toEqual([mw.name, true]);
  });

  it("a check that ends with only its verdict is not pushed by the stack", async () => {
    const ctx = makeCanonicalLoopContext({
      op: { id: "op-verdict", type: OP_TYPE.verifyDeliverable, lane: "background" },
      turnIdx: 13,
      toolCalls: [],
      assistantContent: "VERDICT: CONFIRMED\n\n| # | value | deliverable says | independent source says | match? |",
      currentUserMessage: "Read each deliverable: the `spreadsheet` tool for spreadsheets (.xlsx/.csv).",
    });
    expect(await runMiddlewarePhase(ctx, "afterModelCall", PUSH_TO_PRODUCE)).toEqual({ kind: "continue" });
    expect(await runMiddlewarePhase(ctx, "beforeTurn", PUSH_TO_PRODUCE)).toEqual({ kind: "continue" });
  });
});
