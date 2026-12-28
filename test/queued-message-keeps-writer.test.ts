// @vitest-environment happy-dom
// A message sent while a turn runs waits in the turn's timeline. One the turn ends
// without reading becomes a row of its own, and says of whose words it holds what
// it said when it was sent, so sending it again says the same. The real store
// scripts, in app.html's order.
import { beforeEach, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Row = Record<string, unknown>;
interface Store {
  startTurn(id: string, anchor: number): void;
  applyEvent(id: string, event: Row): void;
  addInject(id: string, injectId: string, text: string, attachments?: unknown, sentAs?: Row): boolean;
  promoteLiveToMessages(id: string, chat: { messages: Row[] }): Row | null;
}
let store: Store;
beforeEach(() => {
  for (const f of ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js", "chat-stream-finalize.js"]) {
    new Function(readFileSync(join(import.meta.dirname, "../public/js", f), "utf8"))();
  }
  store = (window as unknown as { ChatStreamStore: Store }).ChatStreamStore;
});

it.each<[string, Row | undefined]>([
  ["a button's", { _composedByApp: true }],
  ["one the page wrote around", { _typedParts: ["blue"] }],
  ["one the user typed", {}],
  ["one from a caller that says nothing", undefined],
])("keeps the mark of a queued message: %s", (_name, sentAs) => {
  const chat = { messages: [{ role: "user", content: "start" }] as Row[] };
  store.startTurn("s1", 1);
  store.applyEvent("s1", { type: "stream", delta: "On it." });
  expect(store.addInject("s1", "inj-1", "make it blue", null, sentAs)).toBe(true);
  store.promoteLiveToMessages("s1", chat);
  expect(chat.messages.map((m) => m.content)).toEqual(["start", "On it.", "make it blue"]);
  const { _composedByApp, _typedParts } = chat.messages[2];
  expect({ _composedByApp, _typedParts }).toEqual({ _composedByApp: undefined, _typedParts: undefined, ...sentAs });
});
