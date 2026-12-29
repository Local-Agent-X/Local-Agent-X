/** A chat's messages have one line, whichever way they came, and every place in it ends. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetInjectQueues, drainInjects, hasInjects, pushInject, queuedInjectWithText } from "../agent-loop/inject-queue.js";
import { clearChatHandlerPending, hasChatHandlerPending, markChatHandlerPending } from "../ops/session-bridge.js";
import { acquireTurn, releaseTurn } from "./turn-lock.js";
import { isLineBusy, joinLine, ownerWrites, PREPARATION_MAX_MS, setQueuedMessageStarter, startNextWhenFree, stopLine, TurnNotStarted, type PlaceInLine } from "./turn-order.js";

let chat: string, n = 0, places: PlaceInLine[], ran: string[];
const place = (...options: Parameters<typeof joinLine> extends [string, ...infer Rest] ? Rest : never) => { const p = joinLine(chat, ...options); places.push(p); return p; };
const queue = (text: string) => { ownerWrites(chat); pushInject(chat, text, text, undefined, undefined, true); startNextWhenFree(chat); };
/** A turn that does nothing but say it ran and what it read. */
async function run(name: string, p: PlaceInLine): Promise<void> {
  await p.myTurn();
  const slot = new AbortController();
  acquireTurn(chat, slot);
  p.tookSlot(); p.running();
  ran.push([name, ...drainInjects(chat).map((m) => m.text)].join("+"));
  await new Promise((r) => setTimeout(r, 5));
  releaseTurn(chat, slot.signal);
  p.left();
}
beforeEach(() => {
  chat = `chat-line-${process.pid}-${++n}`; places = []; ran = [];
  setQueuedMessageStarter({ canStart: () => true, start: (_id, message, p) => { places.push(p); void run(message.text, p); } });
});
afterEach(() => { vi.useRealTimers(); for (const p of places) p.left(); releaseTurn(chat); _resetInjectQueues(); });
const why = (p: Promise<unknown>) => p.then(() => "went on", (e: TurnNotStarted) => [e.why, e.wasItsMove]);

describe("the order", () => {
  it("is the one they came in, for messages, commands and posts alike", async () => {
    const first = place();
    queue("m1");
    const command = place({ staysBehindStop: true });
    queue("m2");
    const post = place();
    queue("m3");
    const turns = [run("post", post), run("command", command), run("first", first)];
    await Promise.all(turns);
    await vi.waitFor(() => expect(ran).toEqual(["first+m1", "command+m2", "post+m3"]));
    expect(isLineBusy(chat)).toBe(false);
  });

  it("lets a turn that has nobody ahead start at once, though one runs: it replaces that one", async () => {
    acquireTurn(chat, new AbortController());
    expect(await why(place().myTurn())).toBe("went on");
  });

  it("does not let a running turn read past a message that is a turn of its own", () => {
    const post = (place(), place());
    pushInject(chat, "later");
    expect(hasInjects(chat)).toBe(false);
    expect(drainInjects(chat)).toEqual([]);
    post.left();
    expect(drainInjects(chat).map((m) => m.text)).toEqual(["later"]);
  });

  it("goes on past a turn that came to nothing before it was its move", async () => {
    const [first, answeredAtOnce, next] = [place(), place(), place()];
    answeredAtOnce.left();
    first.left();
    expect(await why(next.myTurn())).toBe("went on");
  });
});

describe("the owner's Stop", () => {
  it("ends what is being prepared, whatever it waits for, and what waits with somebody waiting on it", async () => {
    const preparing = place(), post = place();
    const hung = why(preparing.prepare(new Promise(() => {}))), waited = why(post.myTurn());
    expect(stopLine(chat)).toBe(true);
    expect(await hung).toEqual(["stopped", true]);
    expect(await waited).toEqual(["stopped", false]);
    expect(() => preparing.stillWanted()).toThrow(TurnNotStarted);
  });

  it("never reaches a message sent after it", async () => {
    const stopped = place();
    stopLine(chat);
    const next = place();
    stopped.left();
    expect(await why(next.myTurn())).toBe("went on");
    expect(await why(next.prepare(Promise.resolve()))).toBe("went on");
  });

  it("leaves what the owner typed where it is, to go with their next message", async () => {
    const preparing = place(), command = place({ staysBehindStop: true });
    queue("m1");
    stopLine(chat);
    preparing.left();
    await new Promise((r) => setTimeout(r, 20));
    expect(ran).toEqual([]);
    void run("command", command);
    queue("m2");
    await vi.waitFor(() => expect(ran).toEqual(["command+m1+m2"]));
  });

  it("holds what they typed back from every turn but their own next one", async () => {
    const preparing = place();
    queue("m1");
    stopLine(chat);
    preparing.left();
    // An app notice, a worker's report or a caller's message: the chat is free for it, and it runs alone.
    expect(isLineBusy(chat)).toBe(false);
    await run("notice", place());
    await new Promise((r) => setTimeout(r, 20));
    expect(ran).toEqual(["notice"]);
    expect(queuedInjectWithText(chat, "m1")).toBeDefined();
    queue("m2");
    await vi.waitFor(() => expect(ran).toEqual(["notice", "m1+m2"]));
  });

  it("is not for a turn that runs: that one has its own", async () => {
    const running = place();
    acquireTurn(chat, new AbortController());
    running.tookSlot(); running.running();
    expect(stopLine(chat)).toBe(false);
    expect(await why(running.prepare(Promise.resolve()))).toBe("went on");
  });
});

describe("a place ends", () => {
  it("when its turn is not ready in time, and then even when nobody gives it back", async () => {
    vi.useFakeTimers();
    const hung = place();
    const outcome = why(hung.prepare(new Promise(() => {})));
    await vi.advanceTimersByTimeAsync(PREPARATION_MAX_MS);
    expect(await outcome).toEqual(["took too long", true]);
    expect(isLineBusy(chat)).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(isLineBusy(chat)).toBe(false);
  });

  it("when its caller stops it, before or after it came", async () => {
    const stop = new AbortController();
    const p = place({ stopWith: stop.signal });
    const outcome = why(p.prepare(new Promise(() => {})));
    stop.abort();
    expect(await outcome).toEqual(["stopped", true]);
    p.left();
    expect(await why(place({ stopWith: stop.signal }).prepare(Promise.resolve()))).toEqual(["stopped", false]);
  });

  it("once, however often it is given back", () => {
    markChatHandlerPending(chat);
    const p = place({ first: true });
    p.left(); p.left();
    expect(hasChatHandlerPending(chat)).toBe(true);
    clearChatHandlerPending(chat);
  });
});
