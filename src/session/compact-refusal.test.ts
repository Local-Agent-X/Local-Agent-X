import { expect, it } from "vitest";
import type { Session } from "../types.js";
import { compactRefusal } from "./compact-refusal.js";

const CHAT = "chat-compact-refusal";
const talk = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` })) as Session["messages"];

it("says a chat was compacted before only when it was", () => {
  // One batch of calls from the chat's first row on: there is no row before it to cut at.
  const calls = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, type: "function", function: { name: "read", arguments: "{}" } }));
  const neverCompacted = [{ role: "assistant", content: "", tool_calls: calls }, ...calls.map((c) => ({ role: "tool", tool_call_id: c.id, content: "r" }))] as Session["messages"];
  expect(compactRefusal(CHAT, { messages: neverCompacted })).toBe("Nothing to compact yet: every message is recent enough to send in full.");
  expect(compactRefusal(CHAT, { messages: talk(60), compactionCheckpoint: { summary: "s", coversThrough: 40 } })).toMatch(/^Already compacted/);
  expect(compactRefusal(CHAT, { messages: talk(60) })).toBeNull();
});
