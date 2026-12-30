/**
 * A turn a restart cut off carries on, and holds its chat as any turn does: it
 * ran with no slot, so a message sent meanwhile started a second live turn
 * beside it, and the same message sent again as it was being saved ran twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Op } from "../../../ops/types.js";

const loop = vi.hoisted(() => ({ observer: undefined as undefined | ((op: Op, state: string) => void), cancelled: [] as string[] }));
vi.mock("../../../canonical-loop/index.js", async (original) => ({
  ...await original<typeof import("../../../canonical-loop/index.js")>(),
  opCancel: (opId: string) => { loop.cancelled.push(opId); return { ok: true }; },
  registerTerminalObserver: (observer: (op: Op, state: string) => void) => { loop.observer = observer; return () => {}; },
}));

import { appendOpMessage } from "../../../canonical-loop/public/test-surface.js";
import { readOp, writeOp } from "../../../ops/op-store.js";

let n = 0, chat: string, opId: string, saves: Array<() => void>, session: { messages: object[] };

const setState = (id: string, state: string) => {
  const op = readOp(id)!;
  writeOp({ ...op, status: state, canonical: { ...op.canonical, state } } as never);
};
function interruptedOp(id: string, createdAt: string, state = "running") {
  writeOp({ id, type: "chat_turn", task: "book the table", lane: "interactive", status: "running", sessionId: chat, createdAt, canonical: { flagValue: true, state, sessionId: chat } } as never);
  appendOpMessage({ opId: id, turnIdx: 0, role: "user", createdAt, seqInTurn: 0, messageId: `um-${id}-0-0-a`, content: { text: "book the table" }, sentIds: { clientMessageId: "m-1" } });
}
beforeEach(() => {
  chat = `chat-slot-${process.pid}-${++n}`;
  opId = `op_slot_${process.pid}_${n}`;
  saves = [];
  session = { messages: [] };
  loop.cancelled = [];
  interruptedOp(opId, "2026-01-02T00:00:00.000Z");
});
afterEach(() => { setState(opId, "failed"); });

/** The modules as a server that just started has them. */
async function restarted() {
  vi.resetModules();
  const lock = await import("../../../session/turn-lock.js");
  const received = await import("../../../chat-ws/received-messages.js");
  const orphaned = await import("./orphaned-turn.js");
  orphaned.watchOrphanedChatTurns(() => ({
    getOrCreateSession: () => session, dataDir: "unused", saveSession: async () => {}, memoryManager: { persistTurn: async () => {} },
    flushSession: () => new Promise<void>((r) => { saves.push(r); }),
  }) as never);
  return { ...lock, ...received, ...orphaned };
}
const ends = (state: string) => { setState(opId, state); loop.observer!(readOp(opId)!, state); };

describe("a turn that carries on after a restart", () => {
  it("holds its chat until it is saved, and its message is known all along", async () => {
    const app = await restarted();
    app.holdInterruptedChats();
    expect(app.hasActiveTurn(chat)).toBe(true);
    ends("succeeded");
    expect(app.receiveMessage(chat, { clientMessageId: "m-1" })).toBe(false);
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    expect(session.messages).toHaveLength(1);
    expect(app.hasActiveTurn(chat)).toBe(true);
    expect(app.receiveMessage(chat, { clientMessageId: "m-1" })).toBe(false);
    saves[0]();
    await vi.waitFor(() => expect(app.hasActiveTurn(chat)).toBe(false));
  });

  it("is cancelled by what replaces it, which waits for its save", async () => {
    const app = await restarted();
    app.holdInterruptedChats();
    const next = app.tryAcquireOrReplace(chat, new AbortController(), "next");
    expect(loop.cancelled).toEqual([opId]);
    ends("cancelled");
    await vi.waitFor(() => expect(saves).toHaveLength(1));
    saves[0]();
    expect((await next).reason).toBe("aborted-non-committing");
    app.releaseTurn(chat);
  });

  it("is ended by the user's Stop", async () => {
    const app = await restarted();
    const { terminateChat } = await import("../../../chat-ws/broadcast.js");
    app.holdInterruptedChats();
    terminateChat(chat, { abort: true, errorMessage: "Stopped by user" });
    await vi.waitFor(() => expect(loop.cancelled).toEqual([opId]));
    expect(app.isStopping(chat)).toBe(true);
    app.releaseTurn(chat);
  });

  it("is ended by a Stop that also ends a message waiting for it", async () => {
    const app = await restarted();
    const { terminateChat } = await import("../../../chat-ws/broadcast.js");
    const { joinLine } = await import("../../../session/turn-order.js");
    app.holdInterruptedChats();
    const first = joinLine(chat), waiting = joinLine(chat);
    const ended = waiting.myTurn().then(() => "went on", (e: { why: string }) => e.why);
    terminateChat(chat, { abort: true, errorMessage: "Stopped by user" });
    expect(await ended).toBe("stopped");
    await vi.waitFor(() => expect(loop.cancelled).toEqual([opId]));
    first.left(); waiting.left();
    app.releaseTurn(chat);
  });

  it("does not come back beside a newer turn, nor beside a newer one that was cut off too", async () => {
    const older = `${opId}_older`;
    interruptedOp(older, "2026-01-01T00:00:00.000Z");
    const app = await restarted();
    app.holdInterruptedChats();
    expect(loop.cancelled).toEqual([older]);
    app.releaseTurn(chat);
    loop.cancelled = [];
    app.acquireTurn(chat, new AbortController(), "newer");
    app.holdInterruptedChats();
    expect(loop.cancelled).toEqual([opId, older]);
    app.releaseTurn(chat);
    setState(older, "failed");
  });

  it("leaves a chat free whose turn is paused", async () => {
    setState(opId, "paused");
    const app = await restarted();
    app.holdInterruptedChats();
    expect(app.hasActiveTurn(chat)).toBe(false);
  });
});
