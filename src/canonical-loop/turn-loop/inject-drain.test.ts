// The drain that delivers a mid-turn message hands back the reasoning of the
// reply that message stopped: once, ahead of the user's words, as the
// model's own unfinished turn (kind "cutoff"), and never as something the user typed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpMessageRow } from "../types.js";

const rows: OpMessageRow[] = [];
vi.mock("../store.js", () => ({
  appendOpMessage: vi.fn((row: OpMessageRow) => { rows.push(row); }),
  readOpMessages: vi.fn(() => rows),
  // interrupted-work.ts reads an op's stored steps the first time it is asked.
  readOpTurns: vi.fn(() => []),
}));
vi.mock("../op-persist.js", () => ({ persistOpKeepingSignals: vi.fn() }));
vi.mock("../event-emitter.js", () => ({ emit: vi.fn() }));
const sessionOfOp: Record<string, string> = { "op-drain": "sess-drain", "op-other": "sess-other" };
vi.mock("../../ops/session-bridge.js", () => ({ getSessionForOp: vi.fn((opId: string) => sessionOfOp[opId]), hasGivenChatBack: () => false }));
vi.mock("../../chat-ws/state.js", () => ({ recordInjectRun: vi.fn() }));
vi.mock("../../chat-ws/broadcast.js", () => ({ broadcastToSession: vi.fn() }));

import { drainInjectsIntoTurn, holdCutOffThinking } from "./inject-drain.js";
import { drainInjects, pushInject } from "../../agent-loop/inject-queue.js";
import { recordInjectRun } from "../../chat-ws/state.js";
import { broadcastToSession } from "../../chat-ws/broadcast.js";
import { appendOpMessage } from "../store.js";
import { persistOpKeepingSignals } from "../op-persist.js";
import { turnCameFromPhone } from "../../session/turn-starter.js";
import { keepTurnOrder } from "../turn-order.js";
import { isMidTurnMessageRow, MID_TURN_TEXT_PREFIX } from "../public/message-ids.js";
import type { Op } from "../../ops/types.js";

const op = { id: "op-drain", type: "chat_turn" } as Op;

beforeEach(() => {
  rows.length = 0;
  drainInjects("sess-drain");
  drainInjects("sess-other");
  vi.mocked(broadcastToSession).mockClear();
  vi.mocked(recordInjectRun).mockClear();
  vi.mocked(appendOpMessage).mockClear();
});

describe("drainInjectsIntoTurn after a reply the user cut off", () => {
  it("puts the cut-off reasoning ahead of the user's message, as a cutoff row", () => {
    holdCutOffThinking(op.id, "Restore server.js, then restart it on 3210.");
    pushInject("sess-drain", "start the server then keep going");
    drainInjectsIntoTurn(op, 2);

    expect(rows).toHaveLength(2);
    const [note, user] = rows;
    expect(note.role).toBe("user");
    expect(note.content).toEqual({ text: "Restore server.js, then restart it on 3210.", kind: "cutoff" });
    expect(isMidTurnMessageRow(note.messageId)).toBe(false);
    expect(user.content).toEqual({ text: `${MID_TURN_TEXT_PREFIX}start the server then keep going` });
    expect(isMidTurnMessageRow(user.messageId)).toBe(true);
    expect([note.seqInTurn, user.seqInTurn]).toEqual([0, 1]);
  });

  it("hands it back once: the next drain carries only the user's words", () => {
    holdCutOffThinking(op.id, "a plan");
    pushInject("sess-drain", "first");
    drainInjectsIntoTurn(op, 1);
    pushInject("sess-drain", "second");
    drainInjectsIntoTurn(op, 2);
    expect(rows.map(r => (r.content as { kind?: string }).kind ?? "user")).toEqual(["cutoff", "user", "user"]);
  });

  it("keeps the end of very long reasoning, where its conclusions are", () => {
    holdCutOffThinking(op.id, `${"x".repeat(40_000)}so restart the server.`);
    pushInject("sess-drain", "go");
    drainInjectsIntoTurn(op, 1);
    const text = (rows[0].content as { text: string }).text;
    expect(text).toContain("[…the start is left out]");
    expect(text.endsWith("so restart the server.")).toBe(true);
    expect(text.length).toBeLessThan(33_000);
  });

  it("writes nothing when no message is waiting", () => {
    holdCutOffThinking(op.id, "a plan");
    drainInjectsIntoTurn(op, 1);
    expect(rows).toHaveLength(0);
  });
});

// A photo sent while a turn ran used to be dropped: the mid-turn message
// carried only its words. It now reaches the model on the same row, as
// `images`, which every provider's converter draws (images-to-openai-parts.ts).
describe("drainInjectsIntoTurn with a message from the paired phone", () => {
  it("marks the turn and its op as one the owner took part in from there, and a desktop message marks nothing", () => {
    const turn = { id: "op-drain", type: "chat_turn" } as Op;
    pushInject("sess-drain", "typed at the desk");
    drainInjectsIntoTurn(turn, 1);
    expect([turn.fromPhone, turnCameFromPhone("sess-drain")]).toEqual([undefined, false]);
    pushInject("sess-drain", "from the sofa", undefined, undefined, undefined, true, undefined, undefined, "mobile");
    drainInjectsIntoTurn(turn, 2);
    expect([turn.fromPhone, turnCameFromPhone("sess-drain")]).toEqual([true, true]);
    expect(persistOpKeepingSignals).toHaveBeenCalledExactlyOnceWith(turn);
  });
});

describe("drainInjectsIntoTurn with a photo", () => {
  const photo = { isImage: true, name: "cat.png", url: "/uploads/cat.png" };

  it("puts the photo on the user's row beside the words", () => {
    pushInject("sess-drain", "what breed is this?", "inj-1", [photo]);
    drainInjectsIntoTurn(op, 1);
    expect(rows).toHaveLength(1);
    const content = rows[0].content as { text: string; images?: Array<{ name: string; url: string }> };
    expect(content.text).toBe(`${MID_TURN_TEXT_PREFIX}what breed is this?`);
    expect(content.images).toEqual([expect.objectContaining({ name: "cat.png", url: "/uploads/cat.png" })]);
  });

  it("delivers a photo sent with no words", () => {
    pushInject("sess-drain", "", "inj-2", [photo]);
    drainInjectsIntoTurn(op, 1);
    expect(rows).toHaveLength(1);
    expect((rows[0].content as { images?: unknown[] }).images).toHaveLength(1);
  });

  it("keeps a text-only message's row as it was", () => {
    pushInject("sess-drain", "plain words");
    drainInjectsIntoTurn(op, 1);
    expect(rows[0].content).toEqual({ text: `${MID_TURN_TEXT_PREFIX}plain words` });
  });
});

describe("drainInjectsIntoTurn keeps the ids the message was sent under", () => {
  it("an inject frame's id, and both names for a chat frame taken into the turn, beside the content", () => {
    pushInject("sess-drain", "make it blue", "inj-1");
    pushInject("sess-drain", "and bigger", "cid-2", undefined, "cid-2");
    drainInjectsIntoTurn(op, 1);
    expect(rows.map((r) => r.sentIds)).toEqual([{ injectId: "inj-1" }, { clientMessageId: "cid-2", injectId: "cid-2" }]);
    expect(rows[0].content).toEqual({ text: `${MID_TURN_TEXT_PREFIX}make it blue` });
  });

  it("leaves out an id that is not one, and still delivers the message", () => {
    pushInject("sess-drain", "make it blue", "not an id!");
    drainInjectsIntoTurn(op, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0].sentIds).toEqual({});
  });
});

// The chat shows a mid-turn message as "queued" until this notice arrives
// (public/js/chat-ws-handler.js handleInjectConsumed). The page finds the
// bubble by `injectId`, and draws it from `message` when it no longer has it.
describe("drainInjectsIntoTurn tells the chat which messages the model was given", () => {
  const otherOp = { id: "op-other", type: "chat_turn" } as Op;
  const notices = () => vi.mocked(broadcastToSession).mock.calls;

  it("sends one notice, to the chat, with the message's id and the user's own words", () => {
    pushInject("sess-drain", "make it blue", "inj-blue");
    drainInjectsIntoTurn(op, 1);

    expect(rows[0].content).toEqual({ text: `${MID_TURN_TEXT_PREFIX}make it blue` });
    expect(notices()).toEqual([
      ["sess-drain", { type: "inject_consumed", injectId: "inj-blue", message: "make it blue" }],
    ]);
  });

  it("tells of it, and places it for later tabs, after the words the turn still has on their way", () => {
    const waiting: Array<() => void> = [];
    const end = keepTurnOrder(op.id, (act) => waiting.push(act));
    pushInject("sess-drain", "make it blue", "inj-blue");
    drainInjectsIntoTurn(op, 1);
    end();
    expect(rows).toHaveLength(1);
    expect(notices()).toEqual([]);
    expect(recordInjectRun).not.toHaveBeenCalled();
    for (const act of waiting) act();
    expect(notices()).toHaveLength(1);
    expect(recordInjectRun).toHaveBeenCalledTimes(1);
  });

  it("sends one notice per message, in the order they were typed", () => {
    pushInject("sess-drain", "make it blue", "inj-1");
    pushInject("sess-drain", "and bigger", "inj-2");
    drainInjectsIntoTurn(op, 1);

    expect(notices()).toEqual([
      ["sess-drain", { type: "inject_consumed", injectId: "inj-1", message: "make it blue" }],
      ["sess-drain", { type: "inject_consumed", injectId: "inj-2", message: "and bigger" }],
    ]);
  });

  it("sends each notice only once its message is in the turn", () => {
    pushInject("sess-drain", "make it blue", "inj-1");
    pushInject("sess-drain", "and bigger", "inj-2");
    drainInjectsIntoTurn(op, 1);

    const written = vi.mocked(appendOpMessage).mock.invocationCallOrder;
    const sent = vi.mocked(broadcastToSession).mock.invocationCallOrder;
    expect(written).toHaveLength(2);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBeGreaterThan(written[0]);
    expect(sent[1]).toBeGreaterThan(written[1]);
  });

  it("sends nothing when no message is waiting, held reasoning or not", () => {
    drainInjectsIntoTurn(op, 1);
    holdCutOffThinking(op.id, "a plan");
    drainInjectsIntoTurn(op, 2);
    expect(notices()).toEqual([]);
  });

  it("sends the notice to the session the op belongs to, and none for another chat's message", () => {
    pushInject("sess-drain", "for the first chat", "inj-first");
    pushInject("sess-other", "for the other chat", "inj-other");
    drainInjectsIntoTurn(otherOp, 1);

    expect(rows.map(r => r.content)).toEqual([{ text: `${MID_TURN_TEXT_PREFIX}for the other chat` }]);
    expect(notices()).toEqual([
      ["sess-other", { type: "inject_consumed", injectId: "inj-other", message: "for the other chat" }],
    ]);
  });

  it("sends nothing for an op with no session, and leaves the message waiting", () => {
    pushInject("sess-drain", "make it blue", "inj-blue");
    drainInjectsIntoTurn({ id: "op-no-session", type: "chat_turn" } as Op, 1);

    expect(rows).toHaveLength(0);
    expect(notices()).toEqual([]);
    expect(drainInjects("sess-drain").map(i => i.id)).toEqual(["inj-blue"]);
  });

  it("sends no notice for a message that could not be written into the turn", () => {
    pushInject("sess-drain", "make it blue", "inj-1");
    pushInject("sess-drain", "and bigger", "inj-2");
    vi.mocked(appendOpMessage)
      .mockImplementationOnce((row: OpMessageRow) => { rows.push(row); })
      .mockImplementationOnce(() => { throw new Error("disk full"); });

    expect(() => drainInjectsIntoTurn(op, 1)).toThrow("disk full");
    expect(rows).toHaveLength(1);
    expect(notices().map(([, event]) => event)).toEqual([
      { type: "inject_consumed", injectId: "inj-1", message: "make it blue" },
    ]);
  });

  // What a tab that connects later is replayed (chat-ws/replay.ts): without
  // it, a reload mid-turn loses the message from the running reply.
  it("records each message for tabs that connect later, with the same id and words", () => {
    pushInject("sess-other", "make it blue", "inj-1");
    pushInject("sess-other", "and bigger", "inj-2");
    drainInjectsIntoTurn(otherOp, 1);

    expect(vi.mocked(recordInjectRun).mock.calls).toEqual([
      ["sess-other", "inj-1", "make it blue"],
      ["sess-other", "inj-2", "and bigger"],
    ]);
  });
});
