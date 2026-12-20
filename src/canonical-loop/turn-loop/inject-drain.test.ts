// The drain that delivers a mid-turn message hands back the reasoning of the
// reply that message stopped: once, ahead of the user's words, as the
// model's own unfinished turn (kind "cutoff"), and never as something the user typed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpMessageRow } from "../types.js";

const rows: OpMessageRow[] = [];
vi.mock("../store.js", () => ({
  appendOpMessage: vi.fn((row: OpMessageRow) => { rows.push(row); }),
  readOpMessages: vi.fn(() => rows),
}));
vi.mock("../event-emitter.js", () => ({ emit: vi.fn() }));
vi.mock("../../ops/session-bridge.js", () => ({ getSessionForOp: vi.fn(() => "sess-drain") }));
vi.mock("../../chat-ws/state.js", () => ({ recordInjectRun: vi.fn() }));
vi.mock("../../chat-ws/broadcast.js", () => ({ broadcastToSession: vi.fn() }));

import { drainInjectsIntoTurn, holdCutOffThinking } from "./inject-drain.js";
import { drainInjects, pushInject } from "../../agent-loop/inject-queue.js";
import { isMidTurnMessageRow, MID_TURN_TEXT_PREFIX } from "../public/message-ids.js";
import type { Op } from "../../ops/types.js";

const op = { id: "op-drain", type: "chat_turn" } as Op;

beforeEach(() => {
  rows.length = 0;
  drainInjects("sess-drain");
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
