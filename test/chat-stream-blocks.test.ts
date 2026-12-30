// @vitest-environment happy-dom
//
// Block-timeline contract for the chat stream store (2026-07-16). The old
// render shape kept ONE flat reasoning string that always painted at the top
// of the bubble, so a multi-phase turn (think → answer → tool → think →
// answer) showed a growing "wall of thinking" pinned above text streamed
// after it — and mid-turn user injects spliced ABOVE the whole live row.
// These tests pin the ordered blocks[] timeline that fixes both, including
// the replay path (per-lane wipe + boundary-stamped run deltas from
// replay.ts) that must reconstruct the same timeline after a reconnect.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

interface Block {
  id: string;
  type: "text" | "reasoning" | "inject";
  text: string;
  injectId?: string;
  queueState?: "queued" | "consumed";
  attachments?: unknown[];
}
interface Entry { content: string; reasoning: string; blocks: Block[] }
interface ChatMessage {
  role: string; content: string;
  _blocks?: Block[]; _injectId?: string; _queueState?: string; _reasoning?: string;
  attachments?: unknown[];
}
interface FakeChat { messages: ChatMessage[] }
interface Store {
  get(sessionId: string): Entry | null;
  startTurn(sessionId: string, anchorIdx?: number): unknown;
  applyEvent(sessionId: string, event: Record<string, unknown>): void;
  addInject(sessionId: string, injectId: string, text: string, attachments?: unknown[]): boolean;
  consumeInject(sessionId: string, injectId: string, text?: string): boolean;
  promoteLiveToMessages(sessionId: string, chat: FakeChat): ChatMessage | null;
}

let ChatStreamStore: Store;

beforeEach(() => {
  for (const f of ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js", "chat-stream-finalize.js"]) {
    const src = readFileSync(join(here, "../public/js/" + f), "utf8");
    // eslint-disable-next-line no-new-func
    new Function(src)();
  }
  ChatStreamStore = (globalThis as unknown as { window: { ChatStreamStore: Store } }).window.ChatStreamStore;
});

const shape = (blocks: Block[]) => blocks.map(b => [b.type, b.text] as const);

describe("blocks[] — arrival-order timeline", () => {
  const sid = "s-blocks";

  it("interleaves reasoning and text in the order they streamed (no thinking-first retcon)", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "plan it " });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "carefully" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Step one. " });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "now step two" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Step two." });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([
      ["reasoning", "plan it carefully"],
      ["text", "Step one. "],
      ["reasoning", "now step two"],
      ["text", "Step two."],
    ]);
    // Flat lanes stay intact for persistence/TTS — built from the same events.
    expect(e.content).toBe("Step one. Step two.");
    expect(e.reasoning).toBe("plan it carefullynow step two");
  });

  it("a tool call splits same-lane text into separate blocks (and the lane keeps its \\n\\n break)", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Checking." });
    ChatStreamStore.applyEvent(sid, { type: "tool_start", toolName: "bash", toolCallId: "c1" });
    ChatStreamStore.applyEvent(sid, { type: "tool_end", toolName: "bash", toolCallId: "c1" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Done." });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([
      ["text", "Checking."],
      ["text", "\n\nDone."],
    ]);
    expect(e.content).toBe("Checking.\n\nDone.");
  });

  it("stream replace rewrites the diverging text block in place, leaving other lanes alone", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "hmm" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: '{"tool":"x"}' });
    ChatStreamStore.applyEvent(sid, { type: "stream", replace: true, text: "clean answer" });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([
      ["reasoning", "hmm"],
      ["text", "clean answer"],
    ]);
    expect(e.content).toBe("clean answer");
  });

  // The 2026-09-03 regression, reported from a live turn: a multi-phase
  // think/answer turn rendered as every Thinking chip stacked at the top of
  // the bubble with one slab of answer underneath. Root cause was the text
  // lane's `replace`, which dropped EVERY text block and reseeded one at the
  // tail — so any turn whose text got repaired (the sanitize pass on `done`,
  // tool-call-from-text extraction) lost its whole interleave. Every emitter
  // of a replace hands back a derivative of what streamed, so the matching
  // prefix has to survive.
  it("late-diverging repair keeps the think/answer interleave intact", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "phase one" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "First. " });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "phase two" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Second. " });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "phase three" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Third.<|end|>" });
    // Delivery-time sanitize repair: only the trailing junk changed.
    ChatStreamStore.applyEvent(sid, { type: "stream", replace: true, text: "First. Second. Third." });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([
      ["reasoning", "phase one"],
      ["text", "First. "],
      ["reasoning", "phase two"],
      ["text", "Second. "],
      ["reasoning", "phase three"],
      ["text", "Third."],
    ]);
    expect(e.content).toBe("First. Second. Third.");
  });

  it("identical replace is a no-op on the timeline", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "why" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "A" });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "more" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "B" });
    ChatStreamStore.applyEvent(sid, { type: "stream", replace: true, text: "AB" });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([
      ["reasoning", "why"],
      ["text", "A"],
      ["reasoning", "more"],
      ["text", "B"],
    ]);
  });

  it("mid-timeline divergence drops only the text blocks after the split", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "keep " });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "think" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "WRONG" });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "more" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "ALSO WRONG" });
    ChatStreamStore.applyEvent(sid, { type: "stream", replace: true, text: "keep right" });

    const e = ChatStreamStore.get(sid)!;
    // "keep " survives in place; the remainder collapses into the block where
    // the replacement first disagreed. Reasoning never moves.
    expect(shape(e.blocks)).toEqual([
      ["text", "keep "],
      ["reasoning", "think"],
      ["text", "right"],
      ["reasoning", "more"],
    ]);
    expect(e.content).toBe("keep right");
  });

  it("replace longer than what streamed appends the excess at the tail", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "A" });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "t" });
    ChatStreamStore.applyEvent(sid, { type: "stream", replace: true, text: "A plus more" });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([
      ["text", "A"],
      ["reasoning", "t"],
      ["text", " plus more"],
    ]);
  });

  it("replace with empty text still wipes the lane whole (false-claim retraction)", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "thought" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "a lie" });
    ChatStreamStore.applyEvent(sid, { type: "stream", replace: true, text: "" });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([["reasoning", "thought"]]);
    expect(e.content).toBe("");
  });
});

describe("blocks[] — replay reconstruction (wipe + boundary-stamped run deltas)", () => {
  const sid = "s-replay";

  it("rebuilds the interleaved timeline a fresh client never saw live", () => {
    // Mirror replay.ts frame order for a think→text→tool→text turn:
    // wipes first, then runs in arrival order, then the buffered tool events.
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "stream", replace: true, text: "" });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", replace: true, text: "" });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "let me look" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "partial " });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "\n\nanswer", boundary: true });
    ChatStreamStore.applyEvent(sid, { type: "tool_start", toolName: "bash", toolCallId: "c1" });
    ChatStreamStore.applyEvent(sid, { type: "tool_end", toolName: "bash", toolCallId: "c1" });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([
      ["reasoning", "let me look"],
      ["text", "partial "],
      ["text", "\n\nanswer"],
    ]);
    // Byte-identical lane text — run texts are exact accumulator slices, so
    // the replayed deltas append plainly (post-wipe toolsSinceText is false;
    // no double paragraph break).
    expect(e.content).toBe("partial \n\nanswer");
  });

  it("wipe-then-deltas onto a client that already holds the partial does not double-count", () => {
    ChatStreamStore.startTurn(sid, 0);
    // Live partial before the WS blip.
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "thinking" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "partial" });
    // Reconnect replay.
    ChatStreamStore.applyEvent(sid, { type: "stream", replace: true, text: "" });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", replace: true, text: "" });
    ChatStreamStore.applyEvent(sid, { type: "reasoning", delta: "thinking" });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "partial" });

    const e = ChatStreamStore.get(sid)!;
    expect(e.content).toBe("partial");
    expect(e.reasoning).toBe("thinking");
    expect(shape(e.blocks)).toEqual([
      ["reasoning", "thinking"],
      ["text", "partial"],
    ]);
  });
});

describe("blocks[] — mid-turn injects live INSIDE the turn", () => {
  const sid = "s-inject";

  it("an inject waits under the reply, which goes on above it as one text, and the agent continues beneath it once read", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "working on red " });
    expect(ChatStreamStore.addInject(sid, "inj-1", "make it blue")).toBe(true);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "switching to blue" });

    const e = ChatStreamStore.get(sid)!;
    expect(shape(e.blocks)).toEqual([["text", "working on red switching to blue"], ["inject", "make it blue"]]);
    expect(e.blocks[1]).toMatchObject({ injectId: "inj-1", queueState: "queued" });
    ChatStreamStore.consumeInject(sid, "inj-1");
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Blue." });
    // Post-inject text is a NEW block — the inject visually splits the answer.
    expect(shape(e.blocks)).toEqual([["text", "working on red switching to blue"], ["inject", "make it blue"], ["text", "Blue."]]);
    // Inject text never leaks into the persisted content lane.
    expect(e.content).toBe("working on red switching to blueBlue.");
  });

  it("consumeInject flips queued → consumed; materializes from the replayed message when the echo died", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.addInject(sid, "inj-1", "make it blue");
    expect(ChatStreamStore.consumeInject(sid, "inj-1")).toBe(true);
    expect(ChatStreamStore.get(sid)!.blocks[0].queueState).toBe("consumed");
    // Idempotent.
    expect(ChatStreamStore.consumeInject(sid, "inj-1")).toBe(false);

    // Echo-died path: no local block, but the replay frame carries `message`.
    expect(ChatStreamStore.consumeInject(sid, "inj-2", "and add a border")).toBe(true);
    const b = ChatStreamStore.get(sid)!.blocks[1];
    expect(b).toMatchObject({ type: "inject", injectId: "inj-2", text: "and add a border", queueState: "consumed" });
  });

  it("a message read stands below what the reply it cut had still said", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Alph" });
    ChatStreamStore.addInject(sid, "inj-1", "say BANANA");
    ChatStreamStore.addInject(sid, "inj-2", "twice");
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "a" });
    ChatStreamStore.consumeInject(sid, "inj-1", "say BANANA");
    ChatStreamStore.consumeInject(sid, "inj-2", "twice");
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "BANANA" });
    expect(shape(ChatStreamStore.get(sid)!.blocks)).toEqual([["text", "Alpha"], ["inject", "say BANANA"], ["inject", "twice"], ["text", "BANANA"]]);
  });

  it("a call made while the message waited stays above it, between the words around the call", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Reading." });
    ChatStreamStore.addInject(sid, "inj-1", "and the other file");
    ChatStreamStore.addInject(sid, "inj-2", "both");
    ChatStreamStore.applyEvent(sid, { type: "tool_start", toolName: "read", toolCallId: "c1", args: {} });
    ChatStreamStore.applyEvent(sid, { type: "tool_end", toolName: "read", toolCallId: "c1", result: "ok", allowed: true });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Done." });
    ChatStreamStore.consumeInject(sid, "inj-1");
    ChatStreamStore.consumeInject(sid, "inj-2");
    const e = ChatStreamStore.get(sid)! as Entry & { toolEvents: Array<{ type: string; afterBlock?: string | null }> };
    expect(shape(e.blocks)).toEqual([["text", "Reading."], ["text", "\n\nDone."], ["inject", "and the other file"], ["inject", "both"]]);
    expect(e.toolEvents[0].afterBlock).toBe(e.blocks[0].id);
  });

  it("a message read that stands in the chat as a row still ends the block of words before it", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "Alpha" });
    expect(ChatStreamStore.consumeInject(sid, "row-1")).toBe(false);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "BANANA" });
    expect(shape(ChatStreamStore.get(sid)!.blocks)).toEqual([["text", "Alpha"], ["text", "BANANA"]]);
  });

  it("a message never read leaves the words and the calls around it as they were", () => {
    const chat: FakeChat = { messages: [{ role: "user", content: "go" }] };
    ChatStreamStore.startTurn(sid, 1);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "The answer is hel" });
    ChatStreamStore.addInject(sid, "inj-1", "and?");
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "lo." });
    ChatStreamStore.applyEvent(sid, { type: "tool_start", toolName: "read", toolCallId: "c1", args: {} });
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "More." });
    ChatStreamStore.applyEvent(sid, { type: "done" });
    const msg = ChatStreamStore.promoteLiveToMessages(sid, chat)! as ChatMessage & { _tools: Array<{ afterBlock?: string | null }> };
    expect(shape(msg._blocks!)).toEqual([["text", "The answer is hello."], ["text", "\n\nMore."]]);
    expect(msg._tools[0].afterBlock).toBe(msg._blocks![0].id);
    expect(chat.messages.map(m => m.content)).toEqual(["go", "The answer is hello.\n\nMore.", "and?"]);
  });

  it("promote keeps consumed injects inline in _blocks and re-emits queued ones as user rows AFTER the reply", () => {
    const chat: FakeChat = { messages: [{ role: "user", content: "make a page" }] };
    ChatStreamStore.startTurn(sid, 1);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "building it " });
    ChatStreamStore.addInject(sid, "inj-a", "use blue");
    ChatStreamStore.consumeInject(sid, "inj-a");
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "blue it is" });
    // Sent seconds before `done` — never drained into THIS turn.
    ChatStreamStore.addInject(sid, "inj-b", "also add a footer");
    ChatStreamStore.applyEvent(sid, { type: "done" });

    const msg = ChatStreamStore.promoteLiveToMessages(sid, chat)!;
    expect(msg).not.toBeNull();
    // Consumed inject rides inline; queued one is NOT baked into the row.
    expect(msg._blocks!.map(b => b.type)).toEqual(["text", "inject", "text"]);
    expect(msg._blocks![1]).toMatchObject({ injectId: "inj-a", queueState: "consumed" });
    // messages: user prompt, assistant reply, then the pending inject row.
    expect(chat.messages.map(m => m.role)).toEqual(["user", "assistant", "user"]);
    expect(chat.messages[2]).toMatchObject({
      content: "also add a footer", _injectId: "inj-b", _queueState: "queued",
    });

    // Redundant second done (watchdog replay) must not re-splice anything.
    ChatStreamStore.applyEvent(sid, { type: "done" });
    expect(ChatStreamStore.promoteLiveToMessages(sid, chat)).toBeNull();
    expect(chat.messages).toHaveLength(3);
  });
});

describe("blocks[] — a mid-turn message with a photo", () => {
  const sid = "s-inject-photo";
  const photo = { name: "cat.png", isImage: true, url: "/uploads/cat.png" };

  it("keeps the photo on the inline block, and on the user row a still-queued one becomes", () => {
    const chat: FakeChat = { messages: [{ role: "user", content: "start" }] };
    ChatStreamStore.startTurn(sid, 1);
    ChatStreamStore.applyEvent(sid, { type: "stream", delta: "working" });
    expect(ChatStreamStore.addInject(sid, "inj-p", "what breed?", [photo])).toBe(true);
    expect(ChatStreamStore.get(sid)!.blocks[1]).toMatchObject({ type: "inject", text: "what breed?", attachments: [photo] });
    ChatStreamStore.applyEvent(sid, { type: "done" });
    ChatStreamStore.promoteLiveToMessages(sid, chat);
    expect(chat.messages[2]).toMatchObject({ role: "user", content: "what breed?", _injectId: "inj-p", attachments: [photo] });
  });

  it("a text-only inject has no attachments key", () => {
    ChatStreamStore.startTurn(sid, 0);
    ChatStreamStore.addInject(sid, "inj-t", "words");
    expect("attachments" in ChatStreamStore.get(sid)!.blocks[0]).toBe(false);
  });
});
