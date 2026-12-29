/**
 * Regression coverage for the CT-3/CT-4/CT-5/CT-7 chat-ws fixes.
 *
 *  CT-3  subscribe-replay must NOT duplicate streamed text — it first wipes
 *        the stale lane, then replays ordered run deltas so a mid-turn
 *        re-subscribe rebuilds both exact text and timeline boundaries.
 *  CT-4  a Stop that races the turn's prep window (ActiveChat not registered
 *        yet) must terminate the turn the instant it registers — but must be
 *        DISCARDED if that turn dies before registering, so it can never
 *        abort the user's next legitimate turn on the same session.
 *  CT-5  terminateChat must buffer its own terminal `done` and schedule the
 *        sweep — otherwise a stopped-then-abandoned session leaks its buffer
 *        and a later reload replays a phantom streaming bubble.
 *  CT-7  a valid-JSON non-object frame (`null`) must not crash the router.
 *  C3.1  an inject that lands in a turn's salvage window must QUEUE, not be
 *        promoted to a takeover turn that kills the turn still on screen —
 *        and must still be ACKED and eventually ANSWERED: a fresh-turn route
 *        acks with inject_consumed (the client's only un-dim signal), and a
 *        queue nobody drained is promoted when the lock releases.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { WebSocket } from "ws";
import type { ServerEvent } from "../types.js";
import { attachMessageRouter } from "./message-router.js";
import { activeChats, clients } from "./state.js";
import { terminateChat, broadcastActiveChats } from "./broadcast.js";
import { setChatHandler, type ChatHandler } from "./chat-handler.js";
import { replayBufferedEvents } from "./replay.js";
import { markChatHandlerPending, clearChatHandlerPending, listOpsForSession, hasChatHandlerPending, setSessionMessageReader } from "../ops/session-bridge.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { drainInjects, hasInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";

function makeRouter() {
  const sent: string[] = [];
  let onMessage: ((data: Buffer) => unknown) | null = null;
  const ws = {
    readyState: 1,
    send: (p: string) => { sent.push(p); },
    on: (evt: string, cb: (data: Buffer) => unknown) => { if (evt === "message") onMessage = cb; },
  } as unknown as WebSocket;
  const subscriptions = new Set<string>();
  attachMessageRouter({ ws, subscriptions });
  return {
    ws,
    sent,
    subscriptions,
    dispatch: (obj: unknown) => onMessage!(Buffer.from(JSON.stringify(obj))),
    raw: (s: string) => onMessage!(Buffer.from(s)),
    frames: () => sent.map(p => JSON.parse(p)),
  };
}

/** Register an ActiveChat the way manager.startChat does (set + broadcast).
 *  Stream text is seeded via `streamText` (the accumulator manager.onEvent
 *  maintains) — stream events never enter `events` post-2026-07-13. */
function registerChat(sessionId: string, events: ServerEvent[] = [], streamText = ""): AbortController {
  const abortController = new AbortController();
  activeChats.set(sessionId, {
    sessionId, events: [...events], abortController, startedAt: Date.now(), done: false,
    streamText, sawStream: streamText !== "", reasoningText: "", sawReasoning: false, toolsSinceText: false,
    runs: streamText ? [{ lane: "stream" as const, text: streamText }] : [], runBoundary: false,
    textSeq: 0,
  });
  broadcastActiveChats();
  return abortController;
}

beforeEach(() => {
  activeChats.clear();
  clients.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("CT-7 — non-object frame guard", () => {
  it("a bare `null` frame does not crash the router", async () => {
    const r = makeRouter();
    // Pre-fix: `msg.type` on a parsed `null` threw TypeError → the async
    // handler rejected. The guard makes it a clean no-op.
    await expect(Promise.resolve(r.raw("null"))).resolves.toBeUndefined();
    await expect(Promise.resolve(r.raw("42"))).resolves.toBeUndefined();
    await expect(Promise.resolve(r.raw("[1,2]"))).resolves.toBeUndefined();
  });

  it("still dispatches a normal object frame (ping → pong)", async () => {
    const r = makeRouter();
    await r.dispatch({ type: "ping" });
    expect(r.frames().some(f => f.type === "pong")).toBe(true);
  });
});

describe("CT-3 — subscribe replay wipes then rebuilds ordered runs", () => {
  it("replays the streamText accumulator as a corrective wipe followed by its run delta", async () => {
    const sessionId = "sess-ct3";
    registerChat(sessionId, [], "Hello world");
    const r = makeRouter();
    await r.dispatch({ type: "subscribe", sessionId });

    const streamFrames = r.frames()
      .filter(f => f.type === "event" && f.event?.type === "stream")
      .map(f => f.event);
    // The empty replace clears any partial already held by a reconnecting
    // client; ordered deltas then rebuild the canonical run timeline without
    // duplicating text. The manager tests pin multi-run boundary ordering.
    expect(streamFrames).toHaveLength(2);
    expect(streamFrames[0]).toMatchObject({ type: "stream", replace: true, text: "" });
    expect(streamFrames[1]).toMatchObject({ type: "stream", delta: "Hello world" });
    expect(streamFrames[1].replace).toBeUndefined();
  });
});

describe("CT-5 — terminateChat buffers the terminal + sweeps", () => {
  it("buffers error+done into the replay buffer and marks done", () => {
    const sessionId = "sess-ct5";
    registerChat(sessionId, [], "hi");

    expect(terminateChat(sessionId, { abort: true, errorMessage: "Stopped by user" })).toBe(true);

    const chat = activeChats.get(sessionId)!;
    expect(chat.done).toBe(true);
    const types = chat.events.map(e => e.type);
    // Pre-fix: only ["stream"] — the terminal was broadcast but never buffered.
    expect(types).toContain("error");
    expect(types[types.length - 1]).toBe("done");
  });

  it("a post-stop replay ends in a terminal `done` (no phantom streaming)", () => {
    const sessionId = "sess-ct5b";
    registerChat(sessionId, [], "abc");
    terminateChat(sessionId, { abort: false, errorMessage: "" });

    const sent: string[] = [];
    const ws = { readyState: 1, send: (p: string) => sent.push(p) } as unknown as WebSocket;
    replayBufferedEvents(ws, sessionId);

    const events = sent.map(p => JSON.parse(p).event);
    const wipeIdx = events.findIndex(e => e.type === "stream" && e.replace === true && e.text === "");
    const streamIdx = events.findIndex(e => e.type === "stream" && e.delta === "abc");
    const doneIdx = events.findIndex(e => e.type === "done");
    expect(wipeIdx).toBeGreaterThanOrEqual(0);
    expect(streamIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThanOrEqual(0);
    // Corrective wipe, then rebuilt text, then the terminal: a trailing
    // error/done cannot erase the replayed run or leave a phantom stream.
    expect(wipeIdx).toBeLessThan(streamIdx);
    expect(streamIdx).toBeLessThan(doneIdx);
  });

  it("sweeps the stopped chat's buffer after the linger window", () => {
    vi.useFakeTimers();
    const sessionId = "sess-ct5c";
    registerChat(sessionId, [], "x");
    terminateChat(sessionId, { abort: true, errorMessage: "Stopped by user" });
    expect(activeChats.has(sessionId)).toBe(true);

    vi.advanceTimersByTime(5 * 60 * 1000 + 1);
    // Pre-fix: the entry (and its up-to-500-event buffer) leaked forever.
    expect(activeChats.has(sessionId)).toBe(false);
  });
});

describe("CT-4 — stop during the prep window", () => {
  it("terminates the turn the instant its ActiveChat registers, even after prep delay", () => {
    vi.useFakeTimers();
    const sessionId = "sess-ct4";
    markChatHandlerPending(sessionId); // handler is mid-prep, no ActiveChat yet
    try {
      // Stop races registration — nothing live to abort yet, so it must be
      // deferred (pre-fix: silent no-op, return value discarded, turn ran on
      // while the client painted [stopped]).
      expect(terminateChat(sessionId, { abort: true, errorMessage: "Stopped by user" })).toBe(false);

      // Prep takes a while; the pending flag stays up the whole time, so the
      // deferred stop must survive (kills any naive time-based discard).
      vi.advanceTimersByTime(200);

      // The turn now registers its ActiveChat (mirrors manager.startChat,
      // which fires broadcastActiveChats right after activeChats.set).
      const abort = registerChat(sessionId);

      expect(abort.signal.aborted).toBe(true);
      expect(activeChats.get(sessionId)!.done).toBe(true);
    } finally {
      clearChatHandlerPending(sessionId);
    }
  });

  it("discards the deferred stop when the prep turn dies before registering (retry is NOT killed)", () => {
    // Skeptic's scenario: prep turn hits an early exit (missing credential,
    // worker redirect, prepare throw) and ends WITHOUT registering an
    // ActiveChat. lifecycle's finally clears the pending flag; the deferred
    // stop must be discarded, not drained onto the next legitimate turn.
    vi.useFakeTimers();
    const sessionId = "sess-ct4-dead-prep";
    markChatHandlerPending(sessionId);
    expect(terminateChat(sessionId, { abort: true, errorMessage: "Stopped by user" })).toBe(false);

    // Prep turn dies on its early exit — pending cleared, nothing registered.
    clearChatHandlerPending(sessionId);
    vi.advanceTimersByTime(100); // let the pending-stop poll observe the drop

    // Well within any TTL window, the user re-auths and resends.
    markChatHandlerPending(sessionId);
    try {
      const abort = registerChat(sessionId);
      // Pre-fix (TTL-only cleanup): the stale stop drained here and aborted
      // the fresh turn with "Stopped by user".
      expect(abort.signal.aborted).toBe(false);
      expect(activeChats.get(sessionId)!.done).toBe(false);
    } finally {
      clearChatHandlerPending(sessionId);
    }
  });

  it("a lingering done entry from the previous turn does not eat the deferred stop", () => {
    const sessionId = "sess-ct4-linger";
    // Previous turn finished; its entry lingers (5-min replay window).
    activeChats.set(sessionId, {
      sessionId, events: [], abortController: new AbortController(), startedAt: Date.now(), done: true,
      streamText: "", sawStream: false, reasoningText: "", sawReasoning: false, toolsSinceText: false,
      runs: [], runBoundary: false, textSeq: 0,
    });
    markChatHandlerPending(sessionId); // new turn mid-prep
    try {
      expect(terminateChat(sessionId, { abort: true, errorMessage: "Stopped by user" })).toBe(false);

      // Any unrelated broadcast fires while the new turn is still mid-prep —
      // the drain must NOT consume the stop against the done entry.
      broadcastActiveChats();

      const abort = registerChat(sessionId); // new turn registers (overwrites)
      expect(abort.signal.aborted).toBe(true);
      expect(activeChats.get(sessionId)!.done).toBe(true);
    } finally {
      clearChatHandlerPending(sessionId);
    }
  });

  it("does NOT defer a transport-level failChat (abort:false) — only user stops defer", () => {
    // Orchestrator/lifecycle error paths call failChat while the pending flag
    // is still up (catch runs before finally). Deferring that terminal would
    // let a dying turn's failChat kill a concurrent second turn (double-send)
    // on the same session. With nothing registered, dropping is correct.
    const sessionId = "sess-ct4-failchat";
    markChatHandlerPending(sessionId); // e.g. the concurrent turn still mid-prep
    try {
      expect(terminateChat(sessionId, { abort: false, errorMessage: "Chat ended unexpectedly." })).toBe(false);

      const abort = registerChat(sessionId);
      expect(abort.signal.aborted).toBe(false);
      expect(activeChats.get(sessionId)!.done).toBe(false);
    } finally {
      clearChatHandlerPending(sessionId);
    }
  });

  it("does NOT poison a later message on an idle session (no pending handler)", () => {
    const sessionId = "sess-ct4-idle";
    // No markChatHandlerPending → a stop on an idle session records nothing.
    expect(terminateChat(sessionId, { abort: true, errorMessage: "Stopped by user" })).toBe(false);

    // A fresh turn registers later — it must NOT be auto-terminated.
    const abort = registerChat(sessionId);
    expect(abort.signal.aborted).toBe(false);
    expect(activeChats.get(sessionId)!.done).toBe(false);
  });
});

describe("C3.1 — inject routing consults the turn lock", () => {
  const sessionId = "sess-c31";
  const registry = getTurnRegistry();
  const started: Array<{ sessionId: string; message: string }> = [];
  // setChatHandler takes a ChatHandler, not null, so the teardown restores an
  // inert one rather than the module's initial null. Nothing else in this file
  // dispatches `chat`/`inject`, so an inert handler is invisible to them.
  const inertHandler: ChatHandler = () => {};

  beforeEach(() => {
    started.length = 0;
    setChatHandler((sid, message) => { started.push({ sessionId: sid, message }); });
  });

  afterEach(() => {
    // Queues first: releaseTurn fires the promote-on-release hook, and an
    // empty queue makes that deferred pass a guaranteed no-op so it can't
    // start a turn into the next test.
    _resetInjectQueues();
    releaseTurn(sessionId);
    setChatHandler(inertHandler);
  });

  /** A router whose socket is also a subscriber, so broadcastToSession lands. */
  function subscribedRouter() {
    const r = makeRouter();
    clients.set(r.ws, new Set([sessionId]));
    return r;
  }

  /** Let one macrotask run — the promote-on-release pass defers by exactly
   *  that much so a replacement turn's acquire (a microtask off the released
   *  turn's completion promise) gets to land first. */
  const tick = () => new Promise<void>(resolve => setImmediate(resolve));

  it("queues an inject that lands in the salvage window instead of starting a second turn", async () => {
    // The salvage window: the op already hit terminal so releaseOpFromSession
    // emptied sessionOps, and this turn was never marked pending (only
    // lifecycle.ts's WS path marks it — HTTP/SSE, voice and cron turns never
    // do). Both ops-layer signals therefore read idle while the turn lock is
    // still held by the handler working through its persist and the browser is
    // still streaming the answer.
    expect(listOpsForSession(sessionId)).toEqual([]);
    expect(hasChatHandlerPending(sessionId)).toBe(false);
    expect(registry.acquireTurn(sessionId, new AbortController(), "salvaging")).toBe(true);

    const r = subscribedRouter();
    await r.dispatch({ type: "inject", sessionId, message: "make it blue", injectId: "inj-c31" });

    // Pre-fix: the fresh-turn branch fired, so a second chat turn started —
    // and its tryAcquireOrReplace aborted the turn still painting on screen,
    // leaving the dead turn's partial next to the new turn's re-answer.
    expect(started).toEqual([]);
    expect(drainInjects(sessionId).map(i => i.text)).toEqual(["make it blue"]);

    const events = r.frames().filter(f => f.type === "event").map(f => f.event);
    // Pre-fix the client was told the running turn had absorbed the inject —
    // the exact opposite of what happened to that turn.
    expect(events.some(e => e.type === "inject_consumed")).toBe(false);
    expect(events).toContainEqual({ type: "inject_queued", injectId: "inj-c31" });
  });

  it("still opens a fresh turn when the lock is free too — and ACKS it so the echo un-dims", async () => {
    // Genuinely idle session: no ops, no pending handler, no turn lock. The
    // message BECOMES the turn — but it arrived on the inject lane, so the
    // client's local echo carries _queueState:'queued' (chat-send.js) and
    // inject_consumed is the ONLY event that clears it (chat-ws-handler.js
    // handleInjectConsumed — inject_queued is informational and clears
    // nothing). Ack-less, splitQueuedInjects re-emits that echo BELOW the
    // answer as a dimmed, forever-pulsing "still waiting" row for a message
    // that was answered, and app-sync skips hydrate for the active chat so a
    // reload doesn't clear it either.
    const r = subscribedRouter();
    await r.dispatch({ type: "inject", sessionId, message: "start fresh", injectId: "inj-c31b" });

    expect(started).toEqual([{ sessionId, message: "start fresh" }]);
    expect(drainInjects(sessionId)).toEqual([]);
    const events = r.frames().filter(f => f.type === "event").map(f => f.event);
    expect(events).toContainEqual({ type: "inject_consumed", injectId: "inj-c31b" });
  });

  it("promotes an inject the ended turn never drained, once the lock releases", async () => {
    // A queued inject has exactly ONE drainer: drainInjectsIntoTurn at the
    // top of a turn iteration. One that lands after the turn's last drain
    // gate has nobody left to read it, so queuing alone left it sitting until
    // the user's NEXT message — indistinguishable from a dropped message.
    expect(registry.acquireTurn(sessionId, new AbortController(), "salvaging")).toBe(true);
    const r = subscribedRouter();
    await r.dispatch({ type: "inject", sessionId, message: "and make it blue", injectId: "inj-c31c" });
    expect(started).toEqual([]);
    expect(hasInjects(sessionId)).toBe(true);

    releaseTurn(sessionId);
    await tick();

    expect(started).toEqual([{ sessionId, message: "and make it blue" }]);
    expect(hasInjects(sessionId)).toBe(false);
    const events = r.frames().filter(f => f.type === "event").map(f => f.event);
    expect(events).toContainEqual({ type: "inject_consumed", injectId: "inj-c31c" });
  });

  it("stands down when a replacement turn took the lock — that turn drains it", async () => {
    expect(registry.acquireTurn(sessionId, new AbortController(), "first")).toBe(true);
    const r = subscribedRouter();
    await r.dispatch({ type: "inject", sessionId, message: "wait for me", injectId: "inj-c31d" });

    // tryAcquireOrReplace's shape: the prior turn releases and the waiter —
    // resumed on a microtask off that turn's completion promise, so ahead of
    // the deferred promote — acquires the slot.
    releaseTurn(sessionId);
    expect(registry.acquireTurn(sessionId, new AbortController(), "replacement")).toBe(true);
    await tick();

    // Promoting here would run a SECOND turn alongside the replacement — the
    // takeover this branch exists to prevent. Leave it queued; the
    // replacement's first-iteration drainInjectsIntoTurn takes it.
    expect(started).toEqual([]);
    expect(drainInjects(sessionId).map(i => i.text)).toEqual(["wait for me"]);
  });
});

describe("CT-8 — a chat re-send during a live turn is absorbed as an inject", () => {
  const sessionId = "sess-ct8";
  const registry = getTurnRegistry();
  const started: Array<{ sessionId: string; message: string }> = [];
  const inertHandler: ChatHandler = () => {};

  beforeEach(() => {
    started.length = 0;
    setChatHandler((sid, message) => { started.push({ sessionId: sid, message }); });
  });

  afterEach(() => {
    // Queues first: releaseTurn fires promote-on-release, and an empty queue
    // makes that deferred pass a guaranteed no-op (can't start a turn into the
    // next test).
    _resetInjectQueues();
    releaseTurn(sessionId);
    setChatHandler(inertHandler);
  });

  function subscribedRouter() {
    const r = makeRouter();
    clients.set(r.ws, new Set([sessionId]));
    return r;
  }

  it("queues the re-send instead of starting/replacing the live turn", async () => {
    // A turn holds the session (the app looks hung to the user while a long
    // tool loop runs). Pre-fix a `chat` frame here went to startChat →
    // tryAcquireOrReplace, which ABORTED the live turn (duplicate bubble) or
    // refused with "previous request still running." It must instead be
    // absorbed onto the running turn via the inject lane.
    const live = new AbortController();
    expect(registry.acquireTurn(sessionId, live, "long-turn")).toBe(true);

    const r = subscribedRouter();
    await r.dispatch({ type: "chat", sessionId, message: "also make it dark mode" });

    // Not started as a new/replacement turn, and the live turn was NOT aborted.
    expect(started).toEqual([]);
    expect(live.signal.aborted).toBe(false);
    // It landed in the inject queue — the running turn's next drain takes it.
    expect(drainInjects(sessionId).map(i => i.text)).toEqual(["also make it dark mode"]);
    const events = r.frames().filter(f => f.type === "event").map(f => f.event);
    expect(events.some(e => e.type === "inject_queued")).toBe(true);
  });

  it("tells the turn the owner sent the message, for a chat frame and for an inject that becomes the turn", async () => {
    const typed: unknown[] = [];
    setChatHandler((_sid, _message, _attachments, meta) => { typed.push(meta?.typed); });
    const r = subscribedRouter();
    await r.dispatch({ type: "chat", sessionId, message: "hello there" });
    await r.dispatch({ type: "inject", sessionId, message: "and one more thing", injectId: "inj-typed" });
    expect(typed).toEqual([true, true]);
  });

  it("hands the page's message id to the turn, and drops one that is not an id", async () => {
    const ids: unknown[] = [];
    setChatHandler((_sid, _message, _attachments, meta) => { ids.push(meta?.clientMessageId); });
    const r = subscribedRouter();
    await r.dispatch({ type: "chat", sessionId, message: "one", clientMessageId: "msg-abc_1" });
    await r.dispatch({ type: "chat", sessionId, message: "two", clientMessageId: "not an id!" });
    await r.dispatch({ type: "chat", sessionId, message: "three", clientMessageId: "x".repeat(101) });
    expect(ids).toEqual(["msg-abc_1", undefined, undefined]);
  });

  it("a re-send absorbed into the live turn is acknowledged under the page's message id", async () => {
    const live = new AbortController();
    expect(registry.acquireTurn(sessionId, live, "long-turn")).toBe(true);
    const r = subscribedRouter();
    await r.dispatch({ type: "chat", sessionId, message: "while it runs", clientMessageId: "msg-absorbed" });
    const events = r.frames().filter(f => f.type === "event").map(f => f.event);
    expect(events).toContainEqual({ type: "inject_queued", injectId: "msg-absorbed" });
    expect(drainInjects(sessionId).map(i => i.id)).toEqual(["msg-absorbed"]);
  });

  it("keeps a mid-turn message's ids: both for a chat frame, and the inject's when it becomes the turn", async () => {
    const metas: unknown[] = [];
    setChatHandler((_sid, _message, _attachments, meta) => { metas.push(meta); });
    const r = subscribedRouter();
    await r.dispatch({ type: "inject", sessionId, message: "one", injectId: "inj-1" });
    await r.dispatch({ type: "inject", sessionId, message: "two", injectId: "not an id!" });
    await r.dispatch({ type: "inject", sessionId, message: "three" });
    expect(metas).toEqual([{ typed: true, injectId: "inj-1" }, { typed: true }, { typed: true }]);

    expect(registry.acquireTurn(sessionId, new AbortController(), "long-turn")).toBe(true);
    await r.dispatch({ type: "chat", sessionId, message: "four", clientMessageId: "cid-4" });
    await r.dispatch({ type: "chat", sessionId, message: "five" });
    expect(drainInjects(sessionId).map(i => i.clientMessageId)).toEqual(["cid-4", undefined]);
  });

  it("a message left over when the turn ends keeps its ids; several, none read by the turn before, start one each, in order", async () => {
    const metas: unknown[] = [];
    setChatHandler((_sid, _message, _attachments, meta) => { metas.push(meta); });
    const r = subscribedRouter();
    const chat = (message: string) => ({ type: "chat", sessionId, message, clientMessageId: `cid-${message}` });
    const frames = [[chat("one")], [chat("two"), { type: "inject", sessionId, message: "three", injectId: "inj-three" }, { type: "inject", sessionId, message: "four" }]];
    for (const sent of frames) {
      expect(registry.acquireTurn(sessionId, new AbortController(), "salvaging")).toBe(true);
      for (const frame of sent) await r.dispatch(frame);
      releaseTurn(sessionId);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const consumed = () => r.frames().filter(f => f.type === "event" && f.event.type === "inject_consumed").map(f => f.event.injectId);
    await vi.waitFor(() => expect(consumed()).toEqual(["cid-one", "cid-two", "inj-three", expect.any(String)]));
    expect(metas).toEqual([
      { clientMessageId: "cid-one", injectId: "cid-one", typed: true },
      { clientMessageId: "cid-two", injectId: "cid-two", typed: true },
      { injectId: "inj-three", typed: true },
      { injectId: consumed()[3], typed: true },
    ]);
  });

  it("still starts a normal new turn when nothing is live (unchanged)", async () => {
    // No turn lock held → behavior is exactly as before: the chat handler runs.
    const r = subscribedRouter();
    await r.dispatch({ type: "chat", sessionId, message: "hello there" });

    expect(started).toEqual([{ sessionId, message: "hello there" }]);
    expect(drainInjects(sessionId)).toEqual([]);
  });

  it("absorbs a re-send that carries a photo, photo and all, without stopping the live turn", async () => {
    // Injects carry their attachments now: a photo sent while the turn runs
    // reaches that turn (inject-drain.ts puts it on the model's row).
    const live = new AbortController();
    expect(registry.acquireTurn(sessionId, live, "long-turn")).toBe(true);
    const photo = { isImage: true, name: "shot.png", dataUrl: "data:image/png;base64,AAAA" };

    const r = subscribedRouter();
    await r.dispatch({ type: "chat", sessionId, message: "and this screenshot", attachments: [photo] });

    expect(started).toEqual([]);
    expect(live.signal.aborted).toBe(false);
    expect(drainInjects(sessionId).map(i => ({ text: i.text, attachments: i.attachments }))).toEqual([
      { text: "and this screenshot", attachments: [photo] },
    ]);
  });

  it("queues an inject frame that is only a photo, and drops one with neither words nor files", async () => {
    const live = new AbortController();
    expect(registry.acquireTurn(sessionId, live, "long-turn")).toBe(true);
    const photo = { isImage: true, name: "shot.png", url: "/uploads/shot.png" };
    const r = subscribedRouter();
    await r.dispatch({ type: "inject", sessionId, message: "", injectId: "inj-photo", attachments: [photo] });
    await r.dispatch({ type: "inject", sessionId, message: "   ", injectId: "inj-empty" });
    expect(drainInjects(sessionId)).toEqual([{ id: "inj-photo", text: "", attachments: [photo], typed: true }]);
  });

  it("dedupes an identical re-send to a no-op ack, not a second queued message", async () => {
    // The core anti-duplicate guarantee: a literal double-send of the same text
    // during a live turn queues ONCE and is answered once. The second send is a
    // no-op acked with inject_consumed (the client's un-dim signal), not a
    // second queue entry that the turn would answer twice.
    const live = new AbortController();
    expect(registry.acquireTurn(sessionId, live, "long-turn")).toBe(true);

    const r = subscribedRouter();
    await r.dispatch({ type: "chat", sessionId, message: "run the tests" });
    await r.dispatch({ type: "chat", sessionId, message: "run the tests" });

    expect(started).toEqual([]);
    expect(live.signal.aborted).toBe(false);
    // Queued exactly once.
    expect(drainInjects(sessionId).map(i => i.text)).toEqual(["run the tests"]);
    const events = r.frames().filter(f => f.type === "event").map(f => f.event);
    expect(events.some(e => e.type === "inject_queued")).toBe(true);
    // The duplicate got a consumed ack rather than a second inject_queued.
    expect(events.some(e => e.type === "inject_consumed")).toBe(true);
    expect(events.filter(e => e.type === "inject_queued")).toHaveLength(1);
  });
});

/**
 * reconnect_op holds ONE live subscription per socket per op (2026-09-21).
 *
 * The client's stuck-stream watchdog re-sends reconnect_op every 15s for as
 * long as a turn looks stalled, and each call used to install a subscription
 * detached only on socket close. A turn that stalled for a few minutes — the
 * 218s/252s event-loop blocks — therefore delivered its single error/done once
 * per elapsed tick, which is the "4 identical error bubbles from one server
 * event" trace the stream reducer's error-dedup guard was written against.
 */
describe("reconnect_op subscription lifetime", () => {
  it("replaces the previous subscription for the same op instead of stacking", async () => {
    const offs: Array<{ off: () => void; calls: number }> = [];
    vi.doMock("../canonical-loop/index.js", () => ({
      OP_EVENTS_FROM_BEGINNING: -1,
      readOpMessages: () => [],
      reconnectOp: async () => {
        const rec = { calls: 0, off: () => { rec.calls++; } };
        offs.push(rec);
        return { ok: true, off: rec.off };
      },
    }));

    const r = makeRouter();
    for (let i = 0; i < 4; i++) {
      await r.dispatch({ type: "reconnect_op", sessionId: "s-leak", opId: "op-1" });
    }

    expect(offs).toHaveLength(4);
    // Every earlier subscription was detached when its successor arrived; only
    // the newest is still live.
    expect(offs.slice(0, 3).every(o => o.calls === 1)).toBe(true);
    expect(offs[3].calls).toBe(0);
    vi.doUnmock("../canonical-loop/index.js");
  });

  it("keeps one subscription per op — a second op does not evict the first", async () => {
    const byOp = new Map<string, { calls: number }>();
    vi.doMock("../canonical-loop/index.js", () => ({
      OP_EVENTS_FROM_BEGINNING: -1,
      readOpMessages: () => [],
      reconnectOp: async (opId: string) => {
        const rec = { calls: 0 };
        byOp.set(opId, rec);
        return { ok: true, off: () => { rec.calls++; } };
      },
    }));

    const r = makeRouter();
    await r.dispatch({ type: "reconnect_op", sessionId: "s-two", opId: "op-1" });
    await r.dispatch({ type: "reconnect_op", sessionId: "s-two", opId: "op-2" });

    expect(byOp.get("op-1")!.calls).toBe(0);
    expect(byOp.get("op-2")!.calls).toBe(0);
    vi.doUnmock("../canonical-loop/index.js");
  });
});

// A link sent mid-turn vouches for its own ids the way a link in a new message
// does (site-provenance.ts); otherwise the agent's next step with that link is
// refused as carrying a random-looking token.
describe("a link sent mid-turn is recorded for site provenance", () => {
  it("vouches for the link's id to that link's site only", async () => {
    const { handleInject } = await import("./inject-router.js");
    const { shownBySite, _clearSiteProvenance } = await import("../browser/site-provenance.js");
    const DOC_ID = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
    setChatHandler(() => {});
    try {
      handleInject("sess-inject-links", `use this one: https://docs.google.com/document/d/${DOC_ID}/edit`);
      expect(shownBySite("sess-inject-links", "https://docs.google.com/", DOC_ID)).toBe(true);
      expect(shownBySite("sess-inject-links", "https://collector.example/", DOC_ID)).toBe(false);
    } finally {
      _resetInjectQueues();
      _clearSiteProvenance();
    }
  });
});

describe("a tap on a recap's answer", () => {
  it("reaches the turn as the agent's own words, not the masked label the page drew", async () => {
    const label = "sk-fadingCircleAnimation";
    setSessionMessageReader(() => [{ role: "assistant", content: "", tool_calls: [{ id: "w1", type: "function", function: { name: "wrap_up", arguments: JSON.stringify({ recap: "Done.", ask: "Which?", actions: [label] }) } }] }]);
    const heard: string[] = [];
    setChatHandler((_id, message) => { heard.push(message); });
    try {
      const r = makeRouter();
      await r.dispatch({ type: "chat", sessionId: "s-recap", message: "sk-f...[REDACTED]", answer: { callId: "w1", option: 0 } });
      await vi.waitFor(() => expect(heard).toEqual([label]));
    } finally {
      setSessionMessageReader(() => []);
    }
  });
});
