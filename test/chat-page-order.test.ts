// A reply is drawn in the order the turn went: its words, its tool calls and the
// messages it read, on a page that followed it all along, on one whose link
// broke and came back, and on one opened late. The real chat channel and replay,
// and the page's own store and finalize, over many made-up turns (2026-12-29).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { WebSocket } from "ws";
import { broadcastToSession } from "../src/chat-ws/broadcast.js";
import { buildManager } from "../src/chat-ws/manager.js";
import { replayBufferedEvents } from "../src/chat-ws/replay.js";
import { activeChats, clients, recordInjectRun } from "../src/chat-ws/state.js";
import type { ServerEvent } from "../src/types.js";

interface Block { id: string; type: string; text: string; queueState?: string }
interface ToolEvent { type: string; toolCallId: string; afterBlock?: string | null }
interface Row { role: string; content: string; _blocks?: Block[]; _tools?: ToolEvent[] }
interface Store {
  startTurn(id: string, anchor: number): void;
  applyEvent(id: string, e: unknown): void;
  addInject(id: string, inject: string, text: string): boolean;
  consumeInject(id: string, inject: string, text?: string): boolean;
  promoteLiveToMessages(id: string, chat: { messages: Row[] }): Row | null;
  get(id: string): { content: string; blocks: Block[]; toolEvents: ToolEvent[] };
}
type Segments = (blocks: Block[]) => { count: number; of(t: ToolEvent): number };

const js = (f: string) => readFileSync(new URL("../public/js/" + f, import.meta.url), "utf8");
const PAGE = ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js", "chat-stream-finalize.js"].map(js).join("\n;\n");
const segmentsOf = new Function("window", `${js("chat-turn-flow.js").replace(/if \(typeof window[^\n]*_turnNowTicker[^\n]*/, "")}; return toolSegmentsOf;`)({}) as Segments;
const S = "chat-order";

/** What is drawn, top to bottom, as the page draws it: each call at the end of its segment. */
function drawn(blocks: Block[], tools: ToolEvent[]): string[] {
  const segments = segmentsOf(blocks);
  const calls = (seg: number) => tools.filter((t) => t.type === "start" && segments.of(t) === seg).map((t) => `call ${t.toolCallId}`);
  const out: string[] = [];
  let seg = 0;
  let prior = "";
  for (const b of blocks) {
    if (b.type === "reasoning" || (b.type === "text" && !b.text.trim())) continue;
    const ran = calls(seg++);
    out.push(...ran);
    const words = b.text.replace(/\n+/g, "");
    if (b.type === "text" && prior === "text" && ran.length === 0) out[out.length - 1] += words;
    else out.push(b.type === "text" ? words : `[${b.text}${b.queueState === "queued" ? "?" : ""}]`);
    prior = b.type;
  }
  return [...out, ...calls(seg)];
}

function page() {
  const store = new Function("window", `${PAGE}; return window.ChatStreamStore;`)({}) as Store;
  store.startTurn(S, 0);
  let ws: WebSocket | null = null;
  const take = (raw: string) => {
    const e = JSON.parse(raw).event as ServerEvent | undefined;
    if (!e) return;
    if (e.type === "inject_consumed") store.consumeInject(S, e.injectId, e.message);
    else store.applyEvent(S, e);
  };
  return {
    store,
    linked: () => ws !== null,
    link(replay: boolean) {
      ws = { readyState: 1, bufferedAmount: 0, send: take } as unknown as WebSocket;
      if (replay) replayBufferedEvents(ws, S);
      clients.set(ws, new Set([S]));
    },
    drop() { if (ws) clients.delete(ws); ws = null; },
    shows: () => drawn(store.get(S).blocks, store.get(S).toolEvents),
  };
}

/** A turn, and what it is truly made of. */
function turn() {
  const { onEvent } = buildManager().startChat(S);
  onEvent({ type: "chat_op_started", opId: "op", startedAt: 1 } as ServerEvent);
  const truth: string[] = [];
  let said = false;
  return {
    truth,
    say(x: string) { if (said) truth[truth.length - 1] += x; else truth.push(x); said = true; onEvent({ type: "stream", delta: x }); },
    think(x: string) { onEvent({ type: "reasoning", delta: x }); },
    call(id: string) {
      truth.push(`call ${id}`); said = false;
      onEvent({ type: "tool_start", toolName: "read", toolCallId: id, args: {} });
      onEvent({ type: "tool_end", toolName: "read", toolCallId: id, result: "x", allowed: true });
    },
    read(id: string) { truth.push(`[${id}]`); said = false; recordInjectRun(S, id, id); broadcastToSession(S, { type: "inject_consumed", injectId: id, message: id }); },
    end() { onEvent({ type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }); },
  };
}

beforeEach(() => { vi.useFakeTimers(); activeChats.clear(); clients.clear(); });
afterEach(() => { activeChats.clear(); clients.clear(); vi.useRealTimers(); });

describe("a reply is drawn in the order the turn went", () => {
  it("a relinked page puts a message it had read where the turn read it, and each call where it ran", () => {
    const t = turn();
    const p = page();
    p.link(false);
    t.say("one"); p.store.addInject(S, "M1", "M1"); t.call("c1"); t.read("M1"); t.say("two");
    p.drop(); t.call("c2"); t.say("three"); p.link(true);
    vi.advanceTimersByTime(60);
    expect(t.truth).toEqual(["one", "call c1", "[M1]", "two", "call c2", "three"]);
    expect(p.shows()).toEqual(t.truth);
    // The words after it are what the server holds, with no break of the page's own.
    t.say("!"); vi.advanceTimersByTime(60);
    expect(p.store.get(S).content).toBe(activeChats.get(S)!.streamText);
  });

  it("a call told twice with no relink between keeps its place", () => {
    const t = turn();
    const p = page();
    p.link(false);
    t.say("one"); t.call("c1"); t.say("two");
    vi.advanceTimersByTime(60);
    p.store.applyEvent(S, { type: "tool_start", toolName: "read", toolCallId: "c1", args: {} });
    expect(p.shows()).toEqual(["one", "call c1", "two"]);
  });

  it("300 made-up turns: followed, relinked and opened late, live and once finished", () => {
    let seed = 1;
    const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let k = 1; k <= 300; k++) {
      seed = 7907 * k;
      activeChats.clear(); clients.clear();
      const t = turn();
      const followed = page(), relinked = page();
      followed.link(false); relinked.link(false);
      const waiting: string[] = [], steps: string[] = [];
      for (let i = 0, n = 6 + Math.floor(rnd() * 16); i < n; i++) {
        const r = rnd();
        const step = r < 0.42 ? "say" : r < 0.5 ? "think" : r < 0.64 ? "call" : r < 0.78 ? "send" : r < 0.88 ? "read" : "link";
        steps.push(step);
        if (step === "say") t.say(`w${i}_`);
        else if (step === "think") t.think(`r${i}_`);
        else if (step === "call") t.call(`c${i}`);
        else if (step === "send") {
          waiting.push(`M${i}`);
          followed.store.addInject(S, `M${i}`, `M${i}`);
          relinked.store.addInject(S, `M${i}`, `M${i}`);
        } else if (step === "read") waiting.splice(0).forEach((id) => t.read(id));
        else if (relinked.linked()) relinked.drop(); else relinked.link(true);
        if (rnd() < 0.3) vi.advanceTimersByTime(35);
      }
      if (!relinked.linked()) relinked.link(true);
      vi.advanceTimersByTime(35);
      const late = page();
      late.link(true);
      const unread = waiting.map((id) => `[${id}?]`);
      const what = `turn ${k}: ${steps.join(" ")}`;
      expect(followed.shows(), `followed, ${what}`).toEqual([...t.truth, ...unread]);
      expect(relinked.shows(), `relinked, ${what}`).toEqual([...t.truth, ...unread]);
      expect(late.shows(), `opened late, ${what}`).toEqual(t.truth);
      t.end();
      for (const p of [followed, relinked, late]) {
        const chat = { messages: [] as Row[] };
        const row = p.store.promoteLiveToMessages(S, chat);
        expect(drawn(row?._blocks ?? [], row?._tools ?? []), `finished, ${what}`).toEqual(t.truth);
      }
    }
  });
});
