// What a chat's list row says of its last reply: when it came, and whether it ended
// on a question still open. Both are what the phone marks a chat by.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { markAppWritten } from "../harness-rows.js";
import { recordMessageProvenance } from "../memory/session-message-provenance.js";
import { SessionStore } from "../memory/session-store.js";
import type { Session } from "../types.js";
import { lastReplyOf } from "./last-reply.js";

type Row = ChatCompletionMessageParam;
const user = (content: string): Row => ({ role: "user", content });
const agent = (content: string): Row => ({ role: "assistant", content });
const call = (name: string, args: object): Row => ({ role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] });
const result: Row = { role: "tool", tool_call_id: "c1", content: "ok" };
const asks = (...rows: Row[]) => lastReplyOf(rows).asksUser === true;

describe("a question left with the user", () => {
  const question = call("ask_user", { question: "Production or sandbox?" });

  it("stands while the chat ends on it, shown as text or in a box of its own", () => {
    expect(asks(user("set up Clover"), question, result, agent("Production or sandbox?"))).toBe(true);
    expect(asks(user("set up Clover"), call("wrap_up", { recap: "Done.", ask: "Deploy it?" }), result)).toBe(true);
  });

  it("is over once the user says anything", () => {
    expect(asks(question, result, agent("Production or sandbox?"), user("sandbox"))).toBe(false);
    expect(asks(question, result, agent("Production or sandbox?"), user("sandbox"), agent("On it."))).toBe(false);
  });

  it("still stands when the app adds a worker's report after it", () => {
    expect(asks(user("go"), question, result, agent("Production or sandbox?"), markAppWritten({ role: "assistant", content: "The worker finished." }))).toBe(true);
  });

  it("is none when the call was refused and the turn went on, or the recap asked nothing", () => {
    expect(asks(user("make a deck"), question, result, agent("I chose a dark style. Here is the deck."))).toBe(false);
    expect(asks(user("go"), question, result, call("bash", { command: "ls" }), result, agent("Done."))).toBe(false);
    expect(asks(user("go"), call("wrap_up", { recap: "Done." }), result)).toBe(false);
  });

  it("is never read from a reply's wording", () => {
    expect(asks(user("hi"), agent("Hello! What would you like to do?"))).toBe(false);
  });
});

describe("when the last reply came", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-last-reply-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const at = "2027-01-01T10:00:00.000Z";
  const said = (row: Row, known: object): Row => { recordMessageProvenance(row, known); return row; };

  it("is in the chat's list row, and a rename or the user's next message leaves it", () => {
    const store = new SessionStore(dir);
    const session = { id: "chat-1", title: "Clover", createdAt: 1, updatedAt: 1, messages: [user("hi"), said(agent("Hello."), { createdAt: at })] } as Session;
    store.save(session);
    expect(store.list()[0].repliedAt).toBe(Date.parse(at));
    store.save({ ...session, title: "Renamed", updatedAt: 9, messages: [...session.messages, user("thanks")] });
    expect(store.list()[0]).toMatchObject({ title: "Renamed", updatedAt: 9, repliedAt: Date.parse(at) });
    expect(new SessionStore(dir).list()[0].repliedAt).toBe(Date.parse(at));
  });

  it("is left out when there is no reply, or its time is not known", () => {
    expect(lastReplyOf([user("hi")])).toEqual({});
    expect(lastReplyOf([said(agent("Hello."), { createdAt: at, timeUnknown: true })])).toEqual({});
  });
});
