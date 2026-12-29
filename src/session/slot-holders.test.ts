/** Every holder of a chat's slot, and everything that waits for it, has an end
 *  that does not need the holder to do its part (the list in turn-lock.ts).
 *  A recovered turn's is after-restart.test.ts; a turn's own, and one that never
 *  got to run, received-messages.test.ts; a place in line's deadline, turn-order.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetInjectQueues, pushInject } from "../agent-loop/inject-queue.js";
import { drainInjectsIntoTurn } from "../canonical-loop/turn-loop/inject-drain.js";
import { writeOp } from "../ops/op-store.js";
import { listOpsForSession, opGaveChatBack, releaseOpFromSession, trackOpForSession } from "../ops/session-bridge.js";
import { claimVoiceTurn } from "../server/voice-turn-guard.js";
import { COMPACTION_HOLD_MAX_MS, holdTurnsDuring, settleCompaction } from "./compaction-hold.js";
import { acquireTurn, FINISHING_MAX_MS, hasActiveTurn, isCurrentTurnWriter, markTurnFinishing, onTurnRelease, releaseTurn, stopTurn, tryAcquireOrReplace } from "./turn-lock.js";
import { setQueuedMessageStarter, startNextWhenFree } from "./turn-order.js";

let chat: string, n = 0, started: string[];
beforeEach(() => {
  chat = `chat-holders-${process.pid}-${++n}`; started = [];
  vi.useFakeTimers();
  setQueuedMessageStarter({ canStart: () => true, start: (_id, message, place) => { started.push(message.text); place.left(); } });
});
afterEach(() => { releaseTurn(chat); for (const id of listOpsForSession(chat)) releaseOpFromSession(id); vi.useRealTimers(); _resetInjectQueues(); });
const queue = () => { pushInject(chat, "next"); startNextWhenFree(chat); };
const PAST_ANY_WAIT = 6_000;

describe("a holder that hangs loses the chat", () => {
  it("a running turn: to the owner's Stop", async () => {
    acquireTurn(chat, new AbortController());
    queue();
    stopTurn(chat);
    await vi.advanceTimersByTimeAsync(PAST_ANY_WAIT);
    expect(hasActiveTurn(chat)).toBe(false);
    expect(started).toEqual(["next"]);
  });

  it("a running turn, typed or spoken: to the message that replaces it", async () => {
    const spoken = await claimVoiceTurn(chat, new AbortController().signal);
    const typed = new AbortController();
    const taking = tryAcquireOrReplace(chat, typed);
    await vi.advanceTimersByTimeAsync(PAST_ANY_WAIT);
    expect((await taking).allowed).toBe(true);
    expect(spoken!.signal.aborted).toBe(true);
    spoken!.release(); // late: it is not its slot any more
    expect(isCurrentTurnWriter(chat, typed.signal)).toBe(true);
    expect(hasActiveTurn(chat)).toBe(true);
    const speaking = claimVoiceTurn(chat, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(PAST_ANY_WAIT);
    expect(await speaking).not.toBeNull();
  });

  it("a turn whose last save never ends: in time, and what waits is answered", async () => {
    const saving = new AbortController();
    acquireTurn(chat, saving);
    markTurnFinishing(chat, saving.signal);
    queue();
    await vi.advanceTimersByTimeAsync(FINISHING_MAX_MS - 1_000);
    expect(hasActiveTurn(chat)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hasActiveTurn(chat)).toBe(false);
    expect(started).toEqual(["next"]);
  });

  it("a finished turn's timer does not take the slot from the turn after it", async () => {
    const saving = new AbortController();
    acquireTurn(chat, saving);
    markTurnFinishing(chat, saving.signal);
    releaseTurn(chat, saving.signal);
    acquireTurn(chat, new AbortController());
    await vi.advanceTimersByTimeAsync(FINISHING_MAX_MS * 2);
    expect(hasActiveTurn(chat)).toBe(true);
  });

  it("a compact: each turn that waits goes on in time", async () => {
    void holdTurnsDuring(chat, () => new Promise(() => {}));
    let through = false;
    void settleCompaction(chat).then(() => { through = true; });
    await vi.advanceTimersByTimeAsync(COMPACTION_HOLD_MAX_MS + 1_000);
    expect(through).toBe(true);
  });
});

describe("a queued message does not wait for an op that never ends", () => {
  const op = () => { const id = `op_${chat}`; writeOp({ id, type: "chat_turn", task: "t", lane: "interactive", status: "running", createdAt: new Date().toISOString() } as never); trackOpForSession(id, chat); return id; };

  it("once the turn it ran for gave the chat back", async () => {
    const id = op(), turn = new AbortController();
    acquireTurn(chat, turn);
    onTurnRelease(chat, () => opGaveChatBack(id), turn.signal);
    queue();
    stopTurn(chat);
    await vi.advanceTimersByTimeAsync(PAST_ANY_WAIT);
    expect(started).toEqual(["next"]);
    expect(listOpsForSession(chat)).toEqual([id]); // still there to be killed
  });

  it("nor when that came before the op was known", async () => {
    const id = op();
    queue();
    await vi.advanceTimersByTimeAsync(PAST_ANY_WAIT);
    expect(started).toEqual([]);
    onTurnRelease(chat, () => opGaveChatBack(id), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10);
    expect(started).toEqual(["next"]);
  });

  it("and is not read by it should it move again", () => {
    const id = op();
    opGaveChatBack(id);
    pushInject(chat, "next");
    drainInjectsIntoTurn({ id, type: "chat_turn" } as never, 1);
    startNextWhenFree(chat);
    vi.runAllTimers();
    expect(started).toEqual(["next"]);
  });
});
