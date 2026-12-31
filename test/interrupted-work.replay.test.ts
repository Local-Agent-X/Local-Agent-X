/**
 * A message sent while a run is working must not end the run on the reply to
 * it, replayed on real ops through the real loop (canonicalLoopEntry →
 * scheduler → worker → turn-loop → real completion-gate chain → real
 * commitTurn → real canonical-events.jsonl).
 *
 * Live 2026-12-30, gpt-6.2-sol on a website redesign: fourteen steps of work,
 * a step stopped for the user's question, the answer as plain text, and the
 * run ended there with its plan untouched. The user had to write "ok well keep
 * working". A model that answers and calls its next tool in the same reply
 * never showed this, so the scripts below are the two kinds of model, plus the
 * runs the note must stay out of.
 *
 * WHAT IS FAKED: the per-op adapter (registerAdapterForOp) and the tool
 * dispatcher (setToolDispatcher). The adapter stands for every provider: what
 * each real one reports about a stopped reply is pinned for all of them in
 * src/canonical-loop/adapters/user-cut-off.providers.test.ts. The inject
 * queue, the session bridge, the drain, the gate chain, decide-outcome, the
 * nudge budget and the event log are all real.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  canonicalLoopEntry,
  registerAdapterForOp,
  setToolDispatcher,
  functionToolDispatcher,
  awaitCanonicalOp,
  awaitIdle,
  readCanonicalEvents,
  readOpMessages,
  readOpTurns,
  resetCanonicalRuntime,
  resetScheduler,
} from "../src/canonical-loop/index.js";
import { setMiddlewareStack, _resetMiddlewareStack } from "../src/canonical-loop/middlewares/host.js";
import { INTERRUPTED_WORK_NOTE } from "../src/canonical-loop/turn-loop/interrupted-work.js";
import { _resetInjectQueues, pushInject } from "../src/agent-loop/inject-queue.js";
import { trackOpForSession } from "../src/ops/session-bridge.js";
import { newOpId, readOp } from "../src/ops/op-store.js";
import type { Op } from "../src/ops/types.js";
import type { Adapter, AdapterReport, TurnInput, TurnResult } from "../src/canonical-loop/adapter-contract.js";
import type { ToolCall } from "../src/canonical-loop/contract-types.js";
import type { MiddlewareFiredBody } from "../src/canonical-loop/types.js";

const OPS_BASE = join(homedir(), ".lax", "operations");
const tracked: string[] = [];

const write = (n: number): ToolCall => ({ toolCallId: `iw-write-${n}`, tool: "write", args: { path: `workspace/site/page-${n}.html`, content: "<p>x</p>\n" } });
const lookUp = (n: number): ToolCall => ({ toolCallId: `iw-grep-${n}`, tool: "grep", args: { pattern: "loading", path: "workspace/site" } });

/** `chat_turn`: the op type a mid-run message is delivered to. */
function mkOp(label: string): { op: Op; sessionId: string } {
  const id = newOpId(`iw_${label}_${randomUUID().slice(0, 6)}`);
  const task = "Update the website.";
  tracked.push(id);
  const op = {
    id,
    type: "chat_turn",
    task,
    contextPack: {
      task: { description: task, successCriteria: [], constraints: [], notWhatToRedo: [] },
      context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
      capabilities: {},
      budget: { maxIterations: 10, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 },
      routing: { lane: "interactive" },
      secrets: { allowed: [] },
    },
    lane: "interactive",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] },
    ownerId: "local-user",
    visibility: "private",
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
    model: "fake-test-model",
  } as unknown as Op;
  const sessionId = `sess-${id}`;
  trackOpForSession(id, sessionId);
  return { op, sessionId };
}

const providerState = { adapterName: "iw-fake", adapterVersion: "1", providerPayload: null };

type Step = (report: (r: AdapterReport) => void, turnIdx: number) => TurnResult;

/** Calls tools and goes on. */
const works = (...calls: ToolCall[]): Step => (report, turnIdx) => {
  for (const call of calls) report({ kind: "tool_call_requested", call });
  report({ kind: "message_finalized", message: { messageId: `iw-am-${turnIdx}`, role: "assistant", content: { text: "", toolCalls: calls } } });
  return { providerState, modelStop: "continue" };
};
/** Text and no tool call: the reply that ends a run. */
const says = (text: string): Step => (report, turnIdx) => {
  report({ kind: "message_finalized", message: { messageId: `iw-am-${turnIdx}`, role: "assistant", content: { text } } });
  return { providerState, terminalReason: "done", modelStop: "ended" };
};
/** Text with a tool call in the same reply: answers and carries on. */
const saysAndWorks = (text: string, ...calls: ToolCall[]): Step => (report, turnIdx) => {
  for (const call of calls) report({ kind: "tool_call_requested", call });
  report({ kind: "message_finalized", message: { messageId: `iw-am-${turnIdx}`, role: "assistant", content: { text, toolCalls: calls } } });
  return { providerState, modelStop: "continue" };
};
/** The user sends a message while this reply is streaming, and the adapter
 *  stops it: nothing finalized, the turn handed back (model-stop.ts userCutOff). */
const stoppedByMessage = (sessionId: string, message: string): Step => () => {
  pushInject(sessionId, message);
  return { providerState, terminalReason: "done", cutOffByUser: { thinking: "" } };
};

/** One scripted step per turn; a run that outlives its script says "Done." */
function scripted(steps: Step[], seen: number[]): Adapter {
  return {
    name: "iw-scripted",
    version: "1",
    async runTurn(input: TurnInput, report: (r: AdapterReport) => void): Promise<TurnResult> {
      seen.push(input.turnIdx);
      return (steps[input.turnIdx] ?? says("Done."))(report, input.turnIdx);
    },
    async abort(): Promise<void> { /* scripted turns unwind immediately */ },
  };
}

async function drive(op: Op, steps: Step[]): Promise<number[]> {
  const seen: number[] = [];
  registerAdapterForOp(op.id, () => scripted(steps, seen));
  canonicalLoopEntry(op);
  const result = await awaitCanonicalOp(op.id, 15_000);
  expect(result, `op ${op.id} never reached a terminal state`).not.toBeNull();
  await awaitIdle(5_000);
  expect(readOp(op.id)?.canonical?.state).toBe("succeeded");
  return seen;
}

const notesFired = (opId: string): string[] =>
  readCanonicalEvents(opId)
    .filter(e => e.type === "middleware_fired")
    .map(e => e.body as unknown as MiddlewareFiredBody)
    .filter(body => body.name === "interrupted-work")
    .map(body => `${body.outcome}@${body.turnIdx}`);

const notesRead = (opId: string): number =>
  readOpMessages(opId).filter(row => String((row.content as { text?: string }).text ?? "").startsWith(INTERRUPTED_WORK_NOTE)).length;

const QUESTION = "can they sue us over the loading screen?";

beforeEach(() => {
  _resetInjectQueues();
  // No middlewares: the gate is what is under test, and it must hold with
  // every other backstop out of the picture.
  setMiddlewareStack([]);
  setToolDispatcher(functionToolDispatcher(async () => ({ status: "ok" as const, result: { ok: true } })));
});

afterEach(async () => {
  await awaitIdle(3_000).catch(() => undefined);
  _resetMiddlewareStack();
  _resetInjectQueues();
});

afterAll(() => {
  resetScheduler();
  resetCanonicalRuntime();
  for (const id of tracked) {
    const dir = join(OPS_BASE, id);
    if (existsSync(dir)) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
});

describe("a run interrupted mid-work by a message", () => {
  it("the live run: the model answers and stops, is told once, and goes back to the work", async () => {
    const { op, sessionId } = mkOp("answers_and_stops");
    const seen = await drive(op, [
      works(write(0)),
      works(lookUp(1)),
      stoppedByMessage(sessionId, QUESTION),
      says("No. Falling words are not anyone's property."),
      works(write(4)),
      says("The site is updated."),
    ]);
    // Without the note the run ended on step 3, the answer.
    expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
    expect(notesFired(op.id)).toEqual(["nudge@4"]);
    expect(notesRead(op.id)).toBe(1);
    // The stopped reply is on its stored step and no other, which is what a
    // run resumed after a restart reads it back from.
    expect(readOpTurns(op.id).filter(turn => turn.cutOffByUser).map(turn => turn.turnIdx)).toEqual([2]);
  }, 30_000);

  // Live 2026-12-31: the work was page actions, none of them a change by the
  // committing rule, and the run held no step list of its own.
  it("work that lands nothing (a browser, a search): the model answers and stops, and is told once", async () => {
    const { op, sessionId } = mkOp("lookups_then_answer");
    const seen = await drive(op, [
      works(lookUp(0)),
      works(lookUp(1)),
      stoppedByMessage(sessionId, "why are you doing it that way?"),
      says("Because the other route needs a setting you turned down."),
      works(lookUp(4)),
      says("It is set up."),
    ]);
    expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
    expect(notesFired(op.id)).toEqual(["nudge@4"]);
  }, 30_000);

  // The known cost: these steps look the same as a run that looked one thing
  // up to answer and left its work, so this one is told once too.
  it("an answer being looked up, sharpened by a second message: told once at its end, then let go", async () => {
    const { op, sessionId } = mkOp("question_run");
    const seen = await drive(op, [
      works(lookUp(0)),
      stoppedByMessage(sessionId, "I mean the homepage one"),
      works(lookUp(2)),
      says("The homepage loading screen is in loader.js."),
      says("That is everything."),
    ]);
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    expect(notesFired(op.id)).toEqual(["nudge@4"]);
  }, 30_000);

  it("a model that takes the note as its cue to stop is let go: it is said once", async () => {
    const { op, sessionId } = mkOp("stops_twice");
    const seen = await drive(op, [
      works(write(0)),
      stoppedByMessage(sessionId, "stop, I'll take it from here"),
      says("Stopping here."),
      says("Stopped, as you asked."),
    ]);
    expect(seen).toEqual([0, 1, 2, 3]);
    expect(notesFired(op.id)).toEqual(["nudge@3"]);
  }, 30_000);

  it("a model that answers and carries on in the same reply is never told anything", async () => {
    const { op, sessionId } = mkOp("answers_and_works");
    const seen = await drive(op, [
      works(write(0)),
      stoppedByMessage(sessionId, QUESTION),
      saysAndWorks("No, that is fine. Carrying on.", write(2)),
      says("The site is updated."),
    ]);
    expect(seen).toEqual([0, 1, 2, 3]);
    expect(notesFired(op.id)).toEqual([]);
  }, 30_000);

  it("a model that takes the message as new work and does it is never told anything", async () => {
    const { op, sessionId } = mkOp("redirected");
    const seen = await drive(op, [
      works(write(0)),
      stoppedByMessage(sessionId, "make the header dark instead"),
      works(write(2)),
      says("The header is dark now."),
    ]);
    expect(seen).toEqual([0, 1, 2, 3]);
    expect(notesFired(op.id)).toEqual([]);
  }, 30_000);
});

describe("runs the note stays out of", () => {
  it("a message that arrives as the run is finishing: the model had already ended", async () => {
    const { op, sessionId } = mkOp("follow_up");
    const finishesAsMessageArrives: Step = (report, turnIdx) => {
      pushInject(sessionId, "thanks, and what font is that?");
      return says("The site is updated.")(report, turnIdx);
    };
    const seen = await drive(op, [
      works(write(0)),
      finishesAsMessageArrives,
      says("It is Inter."),
    ]);
    expect(seen).toEqual([0, 1, 2]);
    expect(notesFired(op.id)).toEqual([]);
  }, 30_000);

  it("a run with no message at all", async () => {
    const { op } = mkOp("plain");
    const seen = await drive(op, [works(write(0)), says("The site is updated.")]);
    expect(seen).toEqual([0, 1]);
    expect(notesFired(op.id)).toEqual([]);
  }, 30_000);
});
