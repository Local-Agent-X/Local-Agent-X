// POST /api/compact never saves a chat a turn is writing, and a turn that
// starts while it runs waits for the compacted chat.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

const state = vi.hoisted(() => ({ active: false, summary: null as null | (() => Promise<string>) }));
vi.mock("../../session/turn-lock.js", () => ({ hasActiveTurn: () => state.active }));
vi.mock("../../context-manager/compaction.js", () => ({
  summarizeOldMessages: () => (state.summary ? state.summary() : Promise.resolve("summary")),
}));

import { handleCompactRoute } from "./compact-route.js";
import { isCompactionHeld, settleCompaction } from "../../session/compaction-hold.js";

function req(body: unknown): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers: {}, socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
}

function res() {
  let payload = "";
  const r = {
    writeHead: () => r, setHeader: () => r,
    end: (d?: string) => { payload = d ?? ""; },
  } as unknown as ServerResponse;
  return { r, body: () => JSON.parse(payload) as Record<string, unknown> };
}

function ctxWith(messages: number) {
  const session = {
    id: "chat-c", messages: Array.from({ length: messages }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` })),
    updatedAt: 0,
  };
  const save = vi.fn();
  return {
    session, save,
    ctx: { flushSession: async () => {}, getOrCreateSession: () => session, sessionStore: { save } } as never,
  };
}

const url = new URL("http://127.0.0.1:7007/api/compact");

beforeEach(() => { state.active = false; state.summary = null; });

describe("POST /api/compact", () => {
  it("refuses while a turn is running and leaves the transcript alone", async () => {
    state.active = true;
    const { ctx, save, session } = ctxWith(30);
    const out = res();
    await handleCompactRoute("POST", url, req({ sessionId: "chat-c" }), out.r, ctx);
    expect(out.body()).toEqual({ ok: false, reason: "A turn is running. Compact when it finishes." });
    expect(save).not.toHaveBeenCalled();
    expect(session.messages).toHaveLength(30);
  });

  it("holds a turn that starts mid-compact until the compacted chat is saved", async () => {
    let finish!: (s: string) => void;
    state.summary = () => new Promise<string>((r) => { finish = r; });
    const { ctx, save, session } = ctxWith(30);
    const out = res();
    const compacting = handleCompactRoute("POST", url, req({ sessionId: "chat-c" }), out.r, ctx);
    await vi.waitFor(() => expect(isCompactionHeld("chat-c")).toBe(true));
    let turnSaw: unknown = "nothing yet";
    const turn = settleCompaction("chat-c").then(() => { turnSaw = (session as { compactionCheckpoint?: unknown }).compactionCheckpoint; });
    await Promise.resolve();
    expect(turnSaw).toBe("nothing yet");
    finish("the summary");
    await Promise.all([compacting, turn]);
    expect(save).toHaveBeenCalledOnce();
    expect(out.body()).toMatchObject({ ok: true });
    expect(turnSaw).toEqual({ summary: "the summary", coversThrough: 10 });
    expect(session.messages).toHaveLength(30);
  });
});
