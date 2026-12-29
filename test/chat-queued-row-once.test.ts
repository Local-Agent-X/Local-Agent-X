// A message left queued when its turn ended stands in the chat as a row. The turn
// that reads it later clears that row; it is not drawn a second time inside the
// reply. Drives the REAL source files on the events the server sends.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const js = (f: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../public/js/" + f), "utf8");
type Block = { type: string; text: string };
type Row = { role: string; content: string; _queueState?: string; _blocks?: Block[]; _clientMessageId?: string };
type Event = { type: string; [field: string]: unknown };

function page(...messages: Row[]) {
  const chat = { id: "s", messages };
  const files = ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js", "chat-stream-finalize.js"];
  const { store, consumed, echo } = new Function("window", "chats", "activeChat", `
    var document = { querySelector: () => null, getElementById: () => null }, saveChats = () => {}, renderMessages = () => {};
    ${files.map(js).join("\n;\n")};
    var ChatStreamStore = window.ChatStreamStore;
    ${js("chat-message-echo.js")};
    ${js("chat-ws-handler.js")};
    return { store: ChatStreamStore, consumed: handleInjectConsumed, echo: handleUserMessageEcho };`)({}, [chat], chat);
  const get = (event: Event) => {
    const msg = { type: "event", sessionId: "s", event };
    if (event.type === "inject_consumed") return consumed(msg);
    if (event.type === "user_message") return echo(msg);
    store.applyEvent("s", event);
    if (event.type === "chat_op_started") store.adoptTurn("s", chat.messages.length);
    if (event.type === "done") store.promoteLiveToMessages("s", chat);
  };
  return {
    store, chat,
    get: (...events: Event[]) => events.forEach(get),
    shows: () => chat.messages.map((m) => m.role[0] + ":" + m.content + (m._queueState ? "(queued)" : "")
      + (m._blocks ?? []).filter((b) => b.type === "inject").map((b) => " +" + b.text).join("")),
  };
}
const started = (opId: string): Event => ({ type: "chat_op_started", opId, startedAt: 1 });
const said = (delta: string): Event => ({ type: "stream", delta });
const done: Event = { type: "done" };

describe("a message that was queued when its turn ended", () => {
  it("is shown once when the owner's next message takes it along, after a Stop", () => {
    const p = page({ role: "user", content: "AAA" });
    p.store.startTurn("s", 1);
    p.get(started("A"), said("part"));
    p.store.addInject("s", "q", "QQQ");
    p.get(done);
    expect(p.shows()).toEqual(["u:AAA", "a:part", "u:QQQ(queued)"]);
    p.chat.messages.push({ role: "user", content: "BBB", _clientMessageId: "m-b" });
    p.store.startTurn("s", p.chat.messages.length);
    p.get({ type: "user_message", text: "BBB", clientMessageId: "m-b" }, started("B"), { type: "inject_consumed", injectId: "q", message: "QQQ" }, said("both"), done);
    expect(p.shows()).toEqual(["u:AAA", "a:part", "u:QQQ", "u:BBB", "a:both"]);
  });

  it("is shown once, and two of them too, when they start a turn of their own", () => {
    const p = page({ role: "user", content: "ask" });
    p.store.startTurn("s", 1);
    p.get(started("A"), said("whole"));
    p.store.addInject("s", "i1", "one");
    p.store.addInject("s", "i2", "two");
    p.get(done, { type: "inject_consumed", injectId: "i1" }, { type: "user_message", text: "one" }, started("B"),
      { type: "inject_consumed", injectId: "i2", message: "two" }, said("both answered"), done);
    expect(p.shows()).toEqual(["u:ask", "a:whole", "u:one", "u:two", "a:both answered"]);
  });

  it("sent as a message of its own, is found under the id it was sent with", () => {
    const p = page({ role: "user", content: "one" }, { role: "user", content: "two", _clientMessageId: "m-2" });
    p.store.startTurn("s", 2);
    p.get(started("A"), { type: "inject_consumed", injectId: "m-2", message: "two" }, said("ok"), done);
    expect(p.shows()).toEqual(["u:one", "u:two", "a:ok"]);
  });
});

describe("a message read by the turn it was typed into", () => {
  it("stays inside the reply, and comes back there after a reload lost it", () => {
    const p = page({ role: "user", content: "ask" });
    p.store.startTurn("s", 1);
    p.get(started("A"), said("first "));
    p.store.addInject("s", "i1", "one");
    p.get({ type: "inject_consumed", injectId: "i1", message: "one" }, { type: "inject_consumed", injectId: "i2", message: "two" }, said("then"), done);
    expect(p.shows()).toEqual(["u:ask", expect.stringMatching(/^a:.* \+one \+two$/s)]);
  });
});
