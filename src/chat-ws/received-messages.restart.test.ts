// A server that restarted while a message's turn ran: the turn carries on from
// its op, and the chat is saved only when it ended. The same message sent again
// meanwhile must not start a second turn.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendOpMessage } from "../canonical-loop/public/test-surface.js";
import { readOp, writeOp } from "../ops/op-store.js";

let n = 0;
let chat: string;
let opId: string;

const setState = (state: string, status: string) => {
  const op = readOp(opId)!;
  writeOp({ ...op, status, canonical: { ...op.canonical, state } } as never);
};

beforeEach(() => {
  chat = `chat-restarted-${process.pid}-${++n}`;
  opId = `op_restarted_${process.pid}_${n}`;
  writeOp({ id: opId, type: "chat_turn", task: "book the table", lane: "interactive", status: "running", sessionId: chat, createdAt: new Date().toISOString(), canonical: { flagValue: true, state: "running", sessionId: chat } } as never);
  const row = { opId, turnIdx: 0, role: "user", createdAt: new Date().toISOString() } as const;
  appendOpMessage({ ...row, seqInTurn: 0, messageId: `um-${opId}-0-0-a`, content: { text: "book the table" }, sentIds: { clientMessageId: "m-1" } });
  appendOpMessage({ ...row, seqInTurn: 1, messageId: `inject-${opId}-0-1-b`, content: { text: "a window seat" }, sentIds: { injectId: "i-1" } });
});
afterEach(() => { setState("failed", "failed"); });

/** The module as a server that just started has it. */
async function restarted() {
  vi.resetModules();
  return await import("./received-messages.js");
}

describe("a message answered with no row in the chat", () => {
  it("is still known after a restart, until its chat is erased", async () => {
    const before = await restarted();
    before.receiveMessage(chat, { clientMessageId: "yes-1" });
    before.messageAnswered(chat, { clientMessageId: "yes-1" });
    const after = await restarted();
    expect(after.receiveMessage(chat, { clientMessageId: "yes-1" })).toBe(false);
    expect(after.receiveMessage(`${chat}-other`, { clientMessageId: "yes-1" })).toBe(true);
    (await import("./answered-messages.js")).forgetAnswered(chat);
    expect((await restarted()).receiveMessage(chat, { clientMessageId: "yes-1" })).toBe(true);
  });

  it("of a private chat leaves nothing on disk", async () => {
    const secret = `private-answered-${process.pid}`;
    const before = await restarted();
    (await import("../session/private-session.js")).markSessionPrivate(secret);
    before.messageAnswered(secret, { clientMessageId: "yes-1" });
    expect(before.receiveMessage(secret, { clientMessageId: "yes-1" })).toBe(false);
    expect((await restarted()).receiveMessage(secret, { clientMessageId: "yes-1" })).toBe(true);
  });
});

describe("a message whose turn a restart cut off", () => {
  it("is received while its op is unfinished, in its own chat", async () => {
    const { receiveMessage } = await restarted();
    expect(receiveMessage(chat, { clientMessageId: "m-1" })).toBe(false);
    expect(receiveMessage(chat, { injectId: "i-1" })).toBe(false);
    expect(receiveMessage(`${chat}-other`, { clientMessageId: "m-1" })).toBe(true);
    expect(receiveMessage(chat, { clientMessageId: "m-2" })).toBe(true);
  });

  it("is known by the saved chat alone once the op ended", async () => {
    const { receiveMessage } = await restarted();
    expect(receiveMessage(chat, { clientMessageId: "m-1" })).toBe(false);
    setState("failed", "failed");
    expect(receiveMessage(chat, { clientMessageId: "m-1" })).toBe(true);
  });
});
