// The main chat's HTTP stream as it goes over the wire: its headers, its
// keepalive, and one `data:` line per event with credentials masked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../server-context.js";
import type { ServerEvent } from "../types.js";

const turn = vi.hoisted(() => ({ sink: (() => {}) as (e: unknown) => void, finish: () => {}, started: false }));
vi.mock("./chat/run-chat-turn.js", () => ({
  runChatTurn: ({ sseSink }: { sseSink: (e: unknown) => void }) => new Promise<void>((resolve) => {
    turn.sink = sseSink;
    turn.finish = resolve;
    turn.started = true;
  }),
}));

const { handleChatRoutes } = await import("./chat.js");
const { sessionAttended } = await import("../chat-ws/broadcast.js");

const ORIGIN = "http://localhost:7007";
const KEY = "ghp_" + "a".repeat(40);

function open(sessionId: string) {
  const written: string[] = [];
  const head: unknown[] = [];
  const res = {
    destroyed: false, writableEnded: false,
    on: () => {},
    writeHead: (...args: unknown[]) => { head.push(...args); },
    write: (s: string) => written.push(s),
    end() { this.writableEnded = true; },
  };
  const req = { headers: { origin: ORIGIN }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ message: "hi", sessionId })); } } as unknown as IncomingMessage;
  const handled = handleChatRoutes("POST", new URL(`${ORIGIN}/api/chat`), req, res as unknown as ServerResponse, {} as ServerContext, "operator");
  return { written, head, res, handled };
}

beforeEach(() => { turn.started = false; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("POST /api/chat's stream", () => {
  it("sends its headers, a heartbeat every 15 s and each event as a data line, and closes when the turn ends", async () => {
    const { written, head, res, handled } = open("s-wire");
    await vi.waitFor(() => expect(turn.started).toBe(true));
    expect(head).toEqual([200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive",
      "Access-Control-Allow-Origin": ORIGIN,
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      Vary: "Origin",
    }]);
    expect(sessionAttended("s-wire")).toBe(true);

    written.length = 0;
    const plain: ServerEvent = { type: "stream", delta: "Hello" };
    turn.sink(plain);
    turn.sink({ type: "error", message: `refused: ${KEY}` });
    expect(written[0]).toBe('data: {"type":"stream","delta":"Hello"}\n\n');
    expect(written[1]).toMatch(/^data: \{"type":"error","message":"refused: .+"\}\n\n$/);
    expect(written[1]).not.toContain(KEY);

    written.length = 0;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(written).toEqual([": heartbeat\n\n", ": heartbeat\n\n"]);

    turn.finish();
    expect(await handled).toBe(true);
    expect(res.writableEnded).toBe(true);
    expect(sessionAttended("s-wire")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("writes nothing to a client that has gone, while the turn runs on", async () => {
    const { written, res, handled } = open("s-gone");
    await vi.waitFor(() => expect(turn.started).toBe(true));
    written.length = 0;
    res.destroyed = true;
    turn.sink({ type: "stream", delta: "Hello" });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(written).toEqual([]);
    turn.finish();
    expect(await handled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
