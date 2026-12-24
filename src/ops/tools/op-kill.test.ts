// "Stop that job" reaches op_kill with no op_id. The turn making the call is
// itself a live op of the session, and usually the newest one, so picking the
// newest live op without leaving that turn out would cancel the reply the user
// is reading while the job kept running. Every op here runs on the real loop,
// held open by an adapter that ends only when its op is cancelled.
import { afterEach, describe, expect, it } from "vitest";
import {
  awaitCanonicalOp, awaitIdle, canonicalLoopEntry, opCancel, registerAdapterForOp, resetBus, resetCanonicalRuntime, resetScheduler,
} from "../../canonical-loop/index.js";
import type { Adapter, TurnResult } from "../../canonical-loop/public/build-adapters.js";
import { newOpId, readOp } from "../op-store.js";
import { trackOpForSession } from "../session-bridge.js";
import type { Op } from "../types.js";
import { opKillTool } from "./op-kill.js";

const NOTHING_TO_KILL = "no live op to kill for this session.";
const started: string[] = [];
let sessions = 0;
const newSession = (): string => `op-kill-session-${++sessions}`;

const turnResult = (terminalReason: "done" | "error"): TurnResult => ({
  providerState: { adapterName: "op-kill-test", adapterVersion: "1", providerPayload: {} },
  terminalReason,
});

/** An adapter whose turn stays open until its op is cancelled. */
function heldOpen(onTurn: () => void): Adapter {
  let release = (): void => {};
  const aborted = new Promise<void>((resolve) => { release = resolve; });
  return {
    name: "op-kill-test",
    version: "1",
    async runTurn(_input, report) {
      onTurn();
      await aborted;
      report({ kind: "error", code: "aborted", message: "aborted", retryable: false });
      return turnResult("error");
    },
    async abort() { release(); },
  };
}

/** An adapter that answers at once and is done. */
const finishes: Adapter = {
  name: "op-kill-test",
  version: "1",
  async runTurn(_input, report) {
    report({ kind: "message_finalized", message: { messageId: "op-kill-answer", role: "assistant", content: { text: "All done." } } });
    return turnResult("done");
  },
  async abort() {},
};

function submit(sessionId: string, type: string, lane: Op["lane"], adapter: Adapter): string {
  const op: Op = {
    id: newOpId("op_kill"), type, task: `${type} work`, contextPack: {} as Op["contextPack"], lane,
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] }, ownerId: "local-user", visibility: "private",
    status: "pending", createdAt: new Date().toISOString(), attemptCount: 0,
  };
  started.push(op.id);
  registerAdapterForOp(op.id, () => adapter);
  trackOpForSession(op.id, sessionId, op.task);
  canonicalLoopEntry(op);
  return op.id;
}

/** Submit an op and return once its turn is under way. */
async function running(sessionId: string, type: string, lane: Op["lane"]): Promise<string> {
  let id = "";
  await new Promise<void>((underWay) => { id = submit(sessionId, type, lane, heldOpen(underWay)); });
  expect(statusOf(id)).toBe("running");
  return id;
}

const runningJob = (sessionId: string): Promise<string> => running(sessionId, "freeform", "build");

async function finishedJob(sessionId: string): Promise<string> {
  const id = submit(sessionId, "freeform", "build", finishes);
  expect((await awaitCanonicalOp(id))?.status).toBe("completed");
  return id;
}

const statusOf = (id: string): string | undefined => readOp(id)?.status;
const kill = (sessionId: string, opId?: string) =>
  opKillTool.execute({ _sessionId: sessionId, ...(opId ? { op_id: opId } : {}) });

/** Which of these live ops ends first, and how. */
const firstToEnd = (...ids: string[]) => Promise.race(ids.map((id) => awaitCanonicalOp(id)));

afterEach(async () => {
  for (const id of started.splice(0)) opCancel(id, "test-cleanup");
  await awaitIdle();
  resetScheduler();
  resetCanonicalRuntime();
  resetBus();
});

describe("op_kill with no op_id", () => {
  // Written out by hand: the types of the turns a person is talking to.
  it.each(["chat_turn", "voice_turn"])("stops the background job, not the newer %s that asked", async (turnType) => {
    const session = newSession();
    const job = await runningJob(session);
    const turn = await running(session, turnType, "interactive");

    const result = await kill(session);

    expect(result).toMatchObject({ content: "op cancelling.", isError: false });
    expect(await firstToEnd(job, turn)).toMatchObject({ opId: job, status: "cancelled" });
    expect(statusOf(job)).toBe("cancelled");
    expect(statusOf(turn)).toBe("running");
    expect(readOp(turn)?.canonical?.cancelRequestedAt).toBeNull();
  });

  it.each(["chat_turn", "voice_turn"])("stops nothing when the %s that asked is the only live op", async (turnType) => {
    const session = newSession();
    const turn = await running(session, turnType, "interactive");

    const result = await kill(session);

    expect(result).toMatchObject({ content: NOTHING_TO_KILL, isError: true });
    expect(statusOf(turn)).toBe("running");
    expect(readOp(turn)?.canonical?.cancelRequestedAt).toBeNull();
  });

  it("stops the newest of two background jobs", async () => {
    const session = newSession();
    const older = await runningJob(session);
    const newer = await runningJob(session);

    expect((await kill(session)).isError).toBe(false);

    expect(await firstToEnd(older, newer)).toMatchObject({ opId: newer, status: "cancelled" });
    expect(statusOf(newer)).toBe("cancelled");
    expect(statusOf(older)).toBe("running");
  });

  it("passes over a newer job that already finished", async () => {
    const session = newSession();
    const live = await runningJob(session);
    const finished = await finishedJob(session);

    expect((await kill(session)).isError).toBe(false);

    expect(await firstToEnd(live)).toMatchObject({ opId: live, status: "cancelled" });
    expect(statusOf(live)).toBe("cancelled");
    expect(statusOf(finished)).toBe("completed");
  });

  it("says there is nothing to kill when the session's only job already finished", async () => {
    const session = newSession();
    const finished = await finishedJob(session);

    expect(await kill(session)).toMatchObject({ content: NOTHING_TO_KILL, isError: true });
    expect(statusOf(finished)).toBe("completed");
  });
});

describe("op_kill with an op_id", () => {
  it("stops the op it names, not the newest", async () => {
    const session = newSession();
    const named = await runningJob(session);
    const newer = await runningJob(session);

    expect((await kill(session, named)).isError).toBe(false);

    expect(await firstToEnd(named, newer)).toMatchObject({ opId: named, status: "cancelled" });
    expect(statusOf(named)).toBe("cancelled");
    expect(statusOf(newer)).toBe("running");
  });
});
