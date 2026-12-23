import { describe, it, expect, beforeEach } from "vitest";
import type { CanonicalLoopContext } from "./types.js";
import {
  createInstructionLedgerMiddleware,
  instructionLedgerMiddleware,
} from "./instruction-ledger.js";
import { extractConstraints } from "../instruction-ledger/extract.js";
import { getOpLedger, opHasConstraints } from "../instruction-ledger/index.js";
// Test-only reset helper — deliberately not on the index.ts public surface.
import { _resetOpLedgers } from "../instruction-ledger/ledger.js";
import type { InstructionLedger } from "../instruction-ledger/index.js";
import { _resetMiddlewareStates } from "./state.js";
import { makeCanonicalLoopContext, type CanonicalLoopContextOverrides } from "./ctx.test-helper.js";

let opCounter = 0;

function ctx(over: CanonicalLoopContextOverrides = {}): CanonicalLoopContext {
  return makeCanonicalLoopContext({
    op: { id: `op-instruction-ledger-${opCounter++}`, type: "agent_spawn", lane: "background" },
    turnIdx: 0,
    currentUserMessage: "Fix the bug in the scheduler.",
    assistantContent: "",
    toolCalls: [],
    toolsCalledThisOp: new Set<string>(),
    ...over,
  });
}

// Real extractor with the LLM confirm stubbed to null — exercises the genuine
// phrase-gate + strong-tier path deterministically, zero network.
const offlineExtract = (msg: string) => extractConstraints(msg, async () => null);

beforeEach(() => {
  _resetMiddlewareStates();
  _resetOpLedgers();
});

describe("instructionLedgerMiddleware", () => {
  it("turn 0: records a workspace-write prohibition for 'don't edit'", async () => {
    const mw = createInstructionLedgerMiddleware(offlineExtract);
    const c = ctx({ currentUserMessage: "Find the root cause but don't edit any code." });
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(getOpLedger(c.op.id)?.prohibitions).toContain("workspace-write");
  });

  it("app_build op: SKIPS extraction (synthetic per-build context is not a user constraint)", async () => {
    let called = false;
    const spyExtract = (msg: string) => { called = true; return offlineExtract(msg); };
    const mw = createInstructionLedgerMiddleware(spyExtract);
    // This message WOULD yield a workspace-write ban on a normal op — but on an
    // app_build op it's the harness-authored per-build context, so it's ignored.
    const c = ctx({
      op: { id: "op-appbuild-x", type: "app_build", lane: "build" },
      currentUserMessage: "You are building a web app. You must NOT edit core LAX; leave the locked files alone; do not edit the baseline.",
    });
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(called).toBe(false); // extractor never ran
    expect(getOpLedger(c.op.id)).toEqual({ prohibitions: [], obligations: [], phrases: [] });
  });

  // Live failure: the main agent delegated a release with its own caution
  // ("keep credential-file access and token output forbidden"), the worker
  // mined that as the user's sensitive-read ban, and every read of its repo
  // was hard-denied. An agent-written task inherits the delegating op's bans.
  it("a message the app sent is never mined: the worker task it quotes is not the user's instruction", async () => {
    let called = false;
    const spyExtract = (msg: string) => { called = true; return offlineExtract(msg); };
    const mw = createInstructionLedgerMiddleware(spyExtract);
    const wake = [
      "(Sent by the app, not typed by the user: background work you started has ended.)",
      '- "Reviewer: Review the uncommitted change in this repository. Do NOT modify any files." finished.',
      "Then, if what the user asked for is still unfinished, take its next step now.",
    ].join("\n");
    // The same words typed by the user are a ban: the lead is what decides.
    expect((await offlineExtract(wake.split("\n")[1]!)).prohibitions).toContain("workspace-write");
    const c = ctx({ op: { id: "op-app-message-wake", type: "chat_turn", lane: "interactive" }, currentUserMessage: wake });
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(called).toBe(false);
    expect(getOpLedger(c.op.id)).toEqual({ prohibitions: [], obligations: [], phrases: [] });
    expect(opHasConstraints(c.op.id)).toBe(false);
  });

  it("agent-authored op: never mines the parent's paraphrase, inherits the delegating op's bans", async () => {
    let called = false;
    const spyExtract = (msg: string) => { called = true; return offlineExtract(msg); };
    const mw = createInstructionLedgerMiddleware(spyExtract);
    const c = ctx({
      op: {
        id: "op-spawn-agent-x", type: "agent_spawn", lane: "agent", taskProvenance: "agent",
        inheritedConstraints: { prohibitions: ["egress"], phrases: ["don't go online"] },
      },
      currentUserMessage: "Merge and deploy the broker fix. Never read credential files or print tokens; don't edit unrelated code.",
    });
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(called).toBe(false);
    expect(getOpLedger(c.op.id)).toEqual({ prohibitions: ["egress"], obligations: [], phrases: ["don't go online"] });
  });

  it("agent-authored op with nothing inherited is unconstrained (fail-open)", async () => {
    const mw = createInstructionLedgerMiddleware(offlineExtract);
    const c = ctx({
      op: { id: "op-spawn-agent-y", type: "agent_spawn", lane: "agent", taskProvenance: "agent" },
      currentUserMessage: "Never read credential files. Don't edit any code.",
    });
    await mw.beforeTurn!(c);
    expect(opHasConstraints(c.op.id)).toBe(false);
  });

  it("harness-authored agent_spawn op: SKIPS extraction (taskProvenance beats op type)", async () => {
    let called = false;
    const spyExtract = (msg: string) => { called = true; return offlineExtract(msg); };
    const mw = createInstructionLedgerMiddleware(spyExtract);
    // The live 2026-07-22 Merchhelm failure: an auto-build chunk worker runs as
    // op type agent_spawn (NOT app_build), and its harness-composed preamble
    // says "Never touch paths outside it" — a STRONG-tier workspace-write match
    // that bricked the preflight. The provenance stamp must skip extraction.
    const c = ctx({
      op: { id: "op-spawn-harness-x", type: "agent_spawn", lane: "agent", taskProvenance: "harness" },
      currentUserMessage: "Your project root is /apps/x. Never touch paths outside it. 1. Read the sentinel. 2. Write the echo file.",
    });
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(called).toBe(false); // extractor never ran
    expect(getOpLedger(c.op.id)).toEqual({ prohibitions: [], obligations: [], phrases: [] });
  });

  it("user-authored agent_spawn op (no provenance stamp): still extracts", async () => {
    const mw = createInstructionLedgerMiddleware(offlineExtract);
    const c = ctx({ currentUserMessage: "Investigate the crash but don't edit any code." });
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(getOpLedger(c.op.id)?.prohibitions).toContain("workspace-write");
  });

  it("turn 0: records the EMPTY ledger for an unconstrained message", async () => {
    const mw = createInstructionLedgerMiddleware(offlineExtract);
    const c = ctx(); // "Fix the bug…" — no constraint cues
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(getOpLedger(c.op.id)).toEqual({ prohibitions: [], obligations: [], phrases: [] });
    expect(opHasConstraints(c.op.id)).toBe(false);
  });

  it("turn 1+: no-op — no extraction, no ledger write", async () => {
    let calls = 0;
    const mw = createInstructionLedgerMiddleware(async () => {
      calls++;
      return { prohibitions: [], obligations: [], phrases: [] };
    });
    const c = ctx({ turnIdx: 1 });
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(calls).toBe(0);
    expect(getOpLedger(c.op.id)).toBeUndefined();
  });

  it("fires once per op — a re-driven turn 0 does not re-extract", async () => {
    let calls = 0;
    const mw = createInstructionLedgerMiddleware(async (): Promise<InstructionLedger> => {
      calls++;
      return { prohibitions: ["workspace-write"], obligations: [], phrases: ["don't edit"] };
    });
    const c = ctx({ currentUserMessage: "don't edit anything" });
    await mw.beforeTurn!(c);
    await mw.beforeTurn!(c);
    expect(calls).toBe(1);
    expect(getOpLedger(c.op.id)?.prohibitions).toEqual(["workspace-write"]);
  });

  it("fail-open: an extractor throw records the empty ledger, never blocks", async () => {
    const mw = createInstructionLedgerMiddleware(async () => {
      throw new Error("extractor exploded");
    });
    const c = ctx({ currentUserMessage: "don't edit anything" });
    const r = await mw.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(getOpLedger(c.op.id)).toEqual({ prohibitions: [], obligations: [], phrases: [] });
    expect(opHasConstraints(c.op.id)).toBe(false);
  });

  it("default instance: unconstrained message takes the no-cue path (no LLM) and stays permissive", async () => {
    // phraseGate finds no cues → extractConstraints returns empty without any
    // confirm call, so the default (un-injected) middleware is network-free here.
    const c = ctx({ currentUserMessage: "Refactor the parser and add tests." });
    const r = await instructionLedgerMiddleware.beforeTurn!(c);
    expect(r.kind).toBe("continue");
    expect(opHasConstraints(c.op.id)).toBe(false);
  });
});

// ctx.userMessage is the session's FIRST user row, not the message that opened
// this op. The ledger's prohibitions/obligations govern THIS op, so they must be
// extracted from the request that opened it — in both directions.
describe("instruction-ledger — extracts from the CURRENT request, not the session's opening line", () => {
  it("records a prohibition stated in the current request even when the opening line had none", async () => {
    const mw = createInstructionLedgerMiddleware(offlineExtract);
    const c = ctx({
      userMessage: "Fix the bug in the scheduler.",
      currentUserMessage: "Find the root cause but don't edit any code.",
    });
    await mw.beforeTurn!(c);
    expect(getOpLedger(c.op.id)?.prohibitions).toContain("workspace-write");
  });

  it("records NO prohibition when only the stale opening line had one", async () => {
    const mw = createInstructionLedgerMiddleware(offlineExtract);
    const c = ctx({
      userMessage: "Find the root cause but don't edit any code.",
      currentUserMessage: "Fix the bug in the scheduler.",
    });
    await mw.beforeTurn!(c);
    expect(getOpLedger(c.op.id)).toEqual({ prohibitions: [], obligations: [], phrases: [] });
    expect(opHasConstraints(c.op.id)).toBe(false);
  });
});
