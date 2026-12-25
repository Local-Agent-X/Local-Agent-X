// A tool call that arrives with only a session id is judged by what was said
// in that session's running op. When it cannot be told which op that is, it
// gets nothing: another conversation's words must never stand in.
import { describe, expect, it } from "vitest";
import { writeOp } from "../ops/op-store.js";
import { trackOpForSession } from "../ops/session-bridge.js";
import type { Op } from "../ops/types.js";
import { liveConversationOf, opConversation } from "./session-conversation.js";
import { appendOpMessage } from "./store.js";

let seq = 0;
const newSession = () => `session-words-${process.pid}-${++seq}`;

function op(sessionId: string, said: string, over: { type?: string; state?: string; runtimeDescriptor?: (id: string) => unknown } = {}): string {
  const id = `op_session_words_${process.pid}_${++seq}`;
  writeOp({
    id, type: over.type ?? "chat_turn", task: said, status: "running", lane: "interactive", createdAt: new Date().toISOString(),
    canonical: { flagValue: true, state: over.state ?? "running", sessionId },
    ...(over.runtimeDescriptor ? { runtimeDescriptor: over.runtimeDescriptor(id) } : {}),
  } as unknown as Op);
  appendOpMessage({ messageId: `m-${seq}`, opId: id, turnIdx: 0, seqInTurn: 0, role: "user", content: { text: said }, createdAt: new Date().toISOString() });
  trackOpForSession(id, sessionId);
  return id;
}

const said = (sessionId: string) => liveConversationOf(sessionId)?.map((m) => m.content);

describe("liveConversationOf", () => {
  it("is the running turn's own messages, as of now", () => {
    const session = newSession();
    const id = op(session, "fix the caret");
    expect(said(session)).toEqual(["fix the caret"]);
    appendOpMessage({ messageId: "late", opId: id, turnIdx: 1, seqInTurn: 0, role: "user", content: { text: "[mid-turn user message] stop" }, createdAt: new Date().toISOString() });
    expect(said(session)).toEqual(["fix the caret", "stop"]);
    expect(liveConversationOf(session)).toEqual(opConversation(id));
  });

  it("a finished turn does not speak for the session", () => {
    const session = newSession();
    op(session, "yes, go ahead", { state: "succeeded" });
    expect(said(session)).toBeUndefined();
    op(session, "what changed?");
    expect(said(session)).toEqual(["what changed?"]);
  });

  it("the chat's turn speaks, not a check running beside it", () => {
    const session = newSession();
    op(session, "verify the page", { type: "agent_turn" });
    op(session, "what changed?");
    expect(said(session)).toEqual(["what changed?"]);
  });

  it("a run that is not a chat's speaks for its own session", () => {
    const session = newSession();
    op(session, "tidy the inbox", { type: "agent_turn" });
    expect(said(session)).toEqual(["tidy the inbox"]);
  });

  it("two runs that could each be the caller are neither", () => {
    const session = newSession();
    op(session, "tidy the inbox", { type: "agent_turn" });
    op(session, "yes, go ahead", { type: "agent_turn" });
    expect(said(session)).toBeUndefined();
  });

  it("a delegated worker's calls carry its op id, and its words are not the chat's", () => {
    const chat = newSession();
    const worker = op(chat, "build the page", { type: "freeform", runtimeDescriptor: (id) => ({ kind: "delegated-op", sessionId: id }) });
    expect(said(worker)).toEqual(["build the page"]);
    expect(said(chat)).toBeUndefined();
  });

  it("an unknown session has none", () => {
    expect(said("nobody-here")).toBeUndefined();
  });
});
