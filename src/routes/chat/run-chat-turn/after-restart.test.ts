/**
 * What a restart does with the chat turns it finds, and who gives a chat back
 * when the part meant to fails: a turn whose op was written and never submitted
 * held its chat for good, on every start; and one this process began in its
 * first seconds was taken for an interrupted one and cancelled.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Op } from "../../../ops/types.js";
import type { Session } from "../../../types.js";

const loop = vi.hoisted(() => ({ observer: undefined as undefined | ((op: Op, state: string) => void) }));
vi.mock("../../../canonical-loop/index.js", async (original) => ({
  ...await original<typeof import("../../../canonical-loop/index.js")>(),
  registerTerminalObserver: (observer: (op: Op, state: string) => void) => { loop.observer = observer; return () => {}; },
}));

const erased = vi.hoisted(() => new Map<string, number>());
vi.mock("../../../sync/session-tombstones.js", async (original) => ({
  ...await original<typeof import("../../../sync/session-tombstones.js")>(), erasedSessions: () => erased,
}));

import { appendOpMessage } from "../../../canonical-loop/public/test-surface.js";
import { readOp, writeOp } from "../../../ops/op-store.js";
import { noteTurnSaved, noteTurnUnsaved, unsavedTurnIds } from "../../../ops/unsaved-turns.js";

let n = 0, chat: string, opId: string, session: Session, flush: () => Promise<void>, writes: typeof import("../../../memory/chat-writes.js");
const dataDir = mkdtempSync(join(tmpdir(), "lax-after-restart-"));
const AT = "2026-06-01T10:00:00.000Z";

function onDisk(id: string, over: object, row = true): void {
  writeOp({ id, type: "chat_turn", task: "book the table", lane: "interactive", status: "pending", sessionId: chat, ownerId: "local-user", visibility: "private", attemptCount: 0, createdAt: AT, ...over } as never);
  if ("savedIsNoted" in over) noteTurnUnsaved(id);
  if (row) appendOpMessage({ opId: id, turnIdx: 0, role: "user", createdAt: AT, seqInTurn: 0, messageId: `um-${id}-0-0-a`, content: { text: "book the table" }, sentIds: { clientMessageId: "m-1" } });
}
/** As a turn of this version leaves its op when the process dies before it is submitted. */
const LEFT = { savedIsNoted: true };
const submitted = (state: string, over: object = {}) => ({ status: "running", canonical: { flagValue: true, state, sessionId: chat, ...over } });
const setState = (state: string) => { const op = readOp(opId)!; writeOp({ ...op, status: state, canonical: { ...op.canonical, state } } as never); };

// The first load of the turn's modules takes seconds, more on a busy machine: it is no part of a case's time.
beforeAll(async () => { await import("./orphaned-turn.js"); }, 120_000);
beforeEach(() => {
  chat = `chat-restart-${process.pid}-${++n}`;
  opId = `op_restart_${process.pid}_${n}`;
  session = { id: chat, title: "Dinner", messages: [], createdAt: 1, updatedAt: 1 } as unknown as Session;
  flush = async () => {};
});
afterEach(() => { vi.useRealTimers(); noteTurnSaved(opId); if (readOp(opId)) writeOp({ ...readOp(opId)!, status: "failed", canonical: { flagValue: true, state: "failed" } } as never); });

/** The modules as a server that just started has them; `serving`: what happens once it listens. */
async function restarted(serving: () => void = () => {}) {
  vi.resetModules();
  writes = await import("../../../memory/chat-writes.js");
  const lock = await import("../../../session/turn-lock.js");
  const interrupted = await import("../../../canonical-loop/public/interrupted-messages.js");
  const orphaned = await import("./orphaned-turn.js");
  const provenance = await import("../../../memory/session-message-provenance.js");
  const ctx = { dataDir, getOrCreateSession: () => session, saveSession: async () => {}, memoryManager: { persistTurn: async () => {} }, flushSession: () => flush() } as never;
  interrupted.noteTurnsFromBefore();
  orphaned.watchOrphanedChatTurns(() => ctx);
  serving();
  return { ...lock, ...orphaned, ...interrupted, ...provenance, ctx };
}
const text = () => session.messages.map((m) => `${m.role}: ${m.content}`).join("\n");

describe("a turn whose op was never submitted", () => {
  it("does not hold its chat, and its message is saved as not answered, once", async () => {
    onDisk(opId, LEFT);
    const app = await restarted();
    app.holdInterruptedChats();
    expect(app.hasActiveTurn(chat)).toBe(false);
    await app.saveUnansweredTurns(app.ctx);
    expect(session.messages).toHaveLength(2);
    expect(text()).toMatch(/^user: book the table\nassistant: .*was not answered/);
    expect(session.messages[1]).toHaveProperty("_error.code", "not_answered");
    expect(app.messageProvenance(session.messages[0])?.sentIds).toEqual({ clientMessageId: "m-1" });
    expect(readOp(opId)).toMatchObject({ status: "failed", canonical: { state: "failed" } });
    const next = await restarted();
    await next.saveUnansweredTurns(next.ctx);
    expect(session.messages).toHaveLength(2);
  });

  it("is told of even when not one row of it was written, after what the chat went on to say", async () => {
    onDisk(opId, LEFT, false);
    session.messages = [{ role: "user", content: "later" }, { role: "assistant", content: "yes" }];
    const app = await restarted();
    await app.saveUnansweredTurns(app.ctx);
    expect(text()).toMatch(/^user: later\nassistant: yes\nuser: book the table\nassistant: .*sent Jun 1, 2026/);
  });

  it("is not said twice in a chat that shows it already", async () => {
    onDisk(opId, LEFT, false);
    const app = await restarted();
    const shown = { role: "user" as const, content: "book the table" };
    app.recordMessageProvenance(shown, { createdAt: "2026-06-01T10:00:02.000Z" });
    session.messages = [shown, { role: "assistant", content: "Error: no such model" }];
    await app.saveUnansweredTurns(app.ctx);
    expect(session.messages).toHaveLength(2);
    expect(readOp(opId)?.status).toBe("failed");
  });

  it("is kept for the next start when its chat could not be saved, and its message can be sent again", async () => {
    onDisk(opId, LEFT);
    flush = async () => { writes.chatWriteFailed(chat); };
    const app = await restarted();
    expect(app.messageOnInterruptedTurn(chat, ["m-1"])).toBe(true);
    await app.saveUnansweredTurns(app.ctx);
    expect(readOp(opId)?.status).toBe("pending");
    expect(app.messageOnInterruptedTurn(chat, ["m-1"])).toBe(false);
    writes.chatWritten(chat); // a later save holds it
    expect(readOp(opId)?.status).toBe("failed");
  });

  it("ends unsaved when an older version left it: that one told of every such turn itself, and its message may be taken back since", async () => {
    onDisk(opId, {});
    session.messages = [{ role: "user", content: "book the big table" }, { role: "assistant", content: "Done." }];
    const app = await restarted();
    await app.saveUnansweredTurns(app.ctx);
    expect(text()).toBe("user: book the big table\nassistant: Done.");
    expect(readOp(opId)).toMatchObject({ status: "failed", canonical: { state: "failed" } });
  });

  it.each([["not put into a chat the owner deleted since", 1, 0], ["put into one deleted before it was sent", -1, 2]])("is %s", async (_, after, rows) => {
    session.removedAt = Date.parse(AT) + after;
    onDisk(opId, LEFT);
    const app = await restarted();
    await app.saveUnansweredTurns(app.ctx);
    expect(session.messages).toHaveLength(rows);
    expect(readOp(opId)?.status).toBe("failed");
  });
});

describe("a turn that ended, whose chat was not saved before the process died", () => {
  const ended = async (state = "succeeded") => {
    onDisk(opId, { status: state === "succeeded" ? "completed" : state, canonical: { flagValue: true, state, sessionId: chat } });
    appendOpMessage({ opId, turnIdx: 0, role: "assistant", createdAt: AT, seqInTurn: 1, messageId: `am-${opId}-0-1-a`, content: { text: "Booked." } });
    noteTurnUnsaved(opId);
    return restarted();
  };

  it("is saved into its chat, once, and holds the chat until then", async () => {
    const app = await ended();
    expect(app.messageOnInterruptedTurn(chat, ["m-1"])).toBe(true);
    app.holdInterruptedChats();
    expect(app.hasActiveTurn(chat)).toBe(true);
    await vi.waitFor(() => expect(app.hasActiveTurn(chat)).toBe(false));
    expect(text()).toBe("user: book the table\nassistant: Booked.");
    expect(unsavedTurnIds()).not.toContain(opId);
    session.messages = []; // the owner deleted them: they do not come back
    const next = await restarted();
    next.holdInterruptedChats();
    expect(next.hasActiveTurn(chat)).toBe(false);
  });

  it("is saved as cut off when it was stopped, and beside a newer turn too", async () => {
    const app = await ended("cancelled");
    app.acquireTurn(chat, new AbortController(), "chat:xai");
    app.holdInterruptedChats();
    await vi.waitFor(() => expect(session.messages).toHaveLength(3));
    expect(session.messages[2]).toHaveProperty("_interrupted", true);
    app.releaseTurn(chat);
  });

  it("is kept for the next start when its chat could not be written", async () => {
    flush = async () => { writes.chatWriteFailed(chat); };
    const app = await ended();
    app.holdInterruptedChats();
    await vi.waitFor(() => expect(app.hasActiveTurn(chat)).toBe(false));
    expect(unsavedTurnIds()).toContain(opId);
    writes.chatWritten(chat); // a later save holds it
    expect(unsavedTurnIds()).not.toContain(opId);
  });

  it.each([
    ["not put into a chat the owner deleted since", "deleted", 1, 0], ["not put into a chat erased since", "erased", 1, 0],
    ["put into the chat an erased one's id names now", "erased", -1, 2],
  ])("is %s", async (_, how, after, rows) => {
    if (how === "deleted") session.removedAt = Date.parse(AT) + after;
    else erased.set(chat, Date.parse(AT) + after);
    const app = await ended();
    app.holdInterruptedChats();
    await vi.waitFor(() => expect(unsavedTurnIds()).not.toContain(opId));
    expect(session.messages).toHaveLength(rows);
  });

  it("does not come back once its chat had it, though its op is told of again", async () => {
    onDisk(opId, { ...LEFT, ...submitted("running") });
    noteTurnSaved(opId);
    const app = await restarted();
    expect(await app.saveOrphanedChatTurn(readOp(opId)!, true, app.ctx)).toBe(false);
    expect(session.messages).toEqual([]);
  });
});

describe("a turn this process started", () => {
  it("is never taken for one the last process left, however early it came", async () => {
    const app = await restarted(() => onDisk(opId, submitted("running")));
    const mine = new AbortController();
    app.acquireTurn(chat, mine, "chat:xai");
    app.holdInterruptedChats();
    expect(readOp(opId)?.canonical?.cancelRequestedAt).toBeUndefined();
    expect(mine.signal.aborted).toBe(false);
    expect(app.messageOnInterruptedTurn(chat, ["m-1"])).toBe(false);
    app.releaseTurn(chat);
  });
});

describe("a chat held for a recovered turn is given back", () => {
  async function held(over: object = {}) {
    onDisk(opId, submitted("running", over));
    const app = await restarted();
    vi.useFakeTimers();
    app.holdInterruptedChats();
    expect(app.hasActiveTurn(chat)).toBe(true);
    return app;
  }

  it("when nothing carries the turn on, which is then cancelled", async () => {
    const app = await held();
    await vi.advanceTimersByTimeAsync(app.NOT_CARRIED_ON_MS - 20_000);
    expect(app.hasActiveTurn(chat)).toBe(true);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(app.hasActiveTurn(chat)).toBe(false);
    expect(readOp(opId)?.canonical?.cancelRequestedAt).toEqual(expect.any(String));
  });

  it("but not while a worker keeps its lease", async () => {
    const app = await held({ leaseOwner: "w1", leaseExpiresAt: "2100-01-01T00:00:00.000Z" });
    await vi.advanceTimersByTimeAsync(3 * app.NOT_CARRIED_ON_MS);
    expect(app.hasActiveTurn(chat)).toBe(true);
    app.releaseTurn(chat);
  });

  it("and saved, when the turn ended and nobody said so", async () => {
    const app = await held();
    setState("succeeded");
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(app.hasActiveTurn(chat)).toBe(false));
    expect(text()).toContain("user: book the table");
  });

  it("when its save hangs, and its message can be sent again", async () => {
    flush = () => new Promise(() => {});
    const app = await held();
    setState("succeeded");
    loop.observer!(readOp(opId)!, "succeeded");
    await vi.advanceTimersByTimeAsync(app.SAVE_HANGS_MS - 15_000);
    expect(app.hasActiveTurn(chat)).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(app.hasActiveTurn(chat)).toBe(false);
    expect(app.messageOnInterruptedTurn(chat, ["m-1"])).toBe(false);
  });

  it("when the turn is paused", async () => {
    const app = await held();
    setState("paused");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(app.hasActiveTurn(chat)).toBe(false);
  });
});
