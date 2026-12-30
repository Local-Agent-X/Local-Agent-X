/** Stream-accumulator replay tests (trim-truncation bug, 2026-07-13 audit;
 *  ordered-runs replay, 2026-07-16).
 *
 *  onEvent used to push every per-token stream delta into chat.events and
 *  trim the buffer to the last 400 past 500 — so on any long turn a mid-turn
 *  WS reconnect replayed only the TAIL, clobbering the client's fuller
 *  partial (and `done` persisted the stub). The fix folds stream text into
 *  chat.streamText on the ActiveChat and keeps stream events out of
 *  chat.events entirely. Replay now sends a per-lane WIPE ({replace,
 *  text:""}) followed by the ordered chat.runs as delta frames
 *  (boundary-stamped where a tool call split the text) so the client's
 *  block timeline rebuilds the live layout; concatenating the replayed
 *  deltas after the wipe must equal the accumulator exactly. These tests
 *  pin that contract:
 *    (a) 600 deltas replay as wipe + ONE merged delta with the FULL text
 *    (b) a replace-shaped stream event resets the accumulator AND the runs
 *    (c) a tool event between deltas yields the client's "\n\n" break
 *    (d) non-stream events still replay in order, tools where they ran
 *    (e) terminateChat's error+done land in the replay
 *    (f) replace-to-EMPTY replays only the corrective wipe (sawStream gates
 *        the frame, not streamText truthiness)
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import type { WebSocket } from "ws";
import type { ServerEvent } from "../types.js";
import { buildManager } from "./manager.js";
import { heartbeatEvent } from "./heartbeat.js";
import { activeChats, clients, recordInjectRun } from "./state.js";
import { terminateChat } from "./broadcast.js";
import { replayBufferedEvents } from "./replay.js";

interface Frame {
  type: string;
  sessionId?: string;
  event?: Record<string, unknown>;
  _replay?: boolean;
}

// Minimal WS double: capture everything sent, parsed. `bufferedAmount`
// models a slow/hung client for the backpressure guard tests.
function makeWs(bufferedAmount = 0): { ws: WebSocket; frames: () => Frame[] } {
  const sent: string[] = [];
  const ws = {
    readyState: 1,
    bufferedAmount,
    send: vi.fn((p: string) => { sent.push(p); }),
  } as unknown as WebSocket;
  return { ws, frames: () => sent.map(p => JSON.parse(p) as Frame) };
}

const delta = (d: string): ServerEvent => ({ type: "stream", delta: d });
const toolStart: ServerEvent = { type: "tool_start", toolName: "web_search", args: {} };
const toolEnd: ServerEvent = { type: "tool_end", toolName: "web_search", result: "ok", allowed: true };

beforeEach(() => {
  activeChats.clear();
  clients.clear();
});

// Reassemble what a legacy client's flat lane would hold after the replay:
// apply the wipe, then append every replayed delta of that lane.
function laneTextFromReplay(frames: Frame[], lane: string): string {
  let text = "";
  for (const f of frames) {
    const e = f.event as { type?: string; replace?: boolean; text?: string; delta?: string } | undefined;
    if (!e || e.type !== lane) continue;
    if (e.replace) text = e.text ?? "";
    else text += e.delta ?? "";
  }
  return text;
}

describe("stream accumulator survives the 500/400 event trim", () => {
  it("(a) 600 deltas replay as wipe + ONE merged delta with the full concatenation", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-long");
    let full = "";
    for (let i = 0; i < 600; i++) {
      const d = `t${i} `;
      full += d;
      onEvent(delta(d));
    }
    // Structural half of the fix: stream events never enter the buffer, so
    // the trim has nothing to truncate.
    expect(activeChats.get("s-long")!.events).toHaveLength(0);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-long");
    const streamFrames = frames().filter(f => f.event?.type === "stream");
    // Uninterrupted deltas merge into a single run: wipe, then one delta.
    expect(streamFrames).toHaveLength(2);
    expect(streamFrames[0].event).toMatchObject({ replace: true, text: "" });
    expect(streamFrames[1].event).toMatchObject({ delta: full });
    expect(streamFrames[0]._replay).toBe(true);
    expect(streamFrames[1]._replay).toBe(true);
    expect(laneTextFromReplay(frames(), "stream")).toBe(full);
  });

  it("(b) a replace-shaped stream event resets the accumulator and the runs", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-replace");
    onEvent(delta("draft one"));
    // Adapter-initiated replacement (tool-call-from-text extraction).
    onEvent({ type: "stream", replace: true, text: "clean" } as ServerEvent);
    onEvent(delta(" tail"));

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-replace");
    // The pre-replace draft never replays — the runs were reset with the
    // accumulator.
    expect(laneTextFromReplay(frames(), "stream")).toBe("clean tail");
    expect(activeChats.get("s-replace")!.streamText).toBe("clean tail");
  });

  it("(c) a tool event between deltas produces the client's \\n\\n paragraph break", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-tools");
    onEvent(delta("Searching now."));
    onEvent(toolStart);
    onEvent(toolEnd);
    onEvent(delta("Found it."));

    // Must match public/js/chat-stream-store.js applyEvent, which inserts
    // "\n\n" before the first delta after a tool card.
    expect(activeChats.get("s-tools")!.streamText).toBe("Searching now.\n\nFound it.");

    // But NOT when the text already ends with a newline (client guard).
    const { onEvent: on2 } = m.startChat("s-tools-nl");
    on2(delta("line\n"));
    on2(toolStart);
    on2(delta("next"));
    expect(activeChats.get("s-tools-nl")!.streamText).toBe("line\nnext");

    // Nor when the delta brings its own (providers/reply-parts.ts).
    const { onEvent: on3 } = m.startChat("s-tools-own");
    on3(delta("Searching now."));
    on3(toolStart);
    on3(delta("\n\nFound it."));
    expect(activeChats.get("s-tools-own")!.streamText).toBe("Searching now.\n\nFound it.");
  });

  it("(d) tool events replay where they ran among the text runs; the post-tool run is boundary-stamped", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-order");
    onEvent(delta("hello "));
    onEvent(toolStart);
    onEvent(delta("world"));
    onEvent(toolEnd);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-order");
    const types = frames().map(f => (f.event as { type: string }).type);
    // wipe, run before the tool, the tool, run after its start, its end.
    expect(types).toEqual(["stream", "stream", "tool_start", "stream", "tool_end"]);
    const deltas = frames().filter(f => f.event?.type === "stream" && !f.event.replace)
      .map(f => f.event as { delta: string; boundary?: boolean });
    expect(deltas[0]).toMatchObject({ delta: "hello " });
    expect(deltas[0].boundary).toBeUndefined();
    // The text as it was sent: whoever draws a paragraph there does it for the tool.
    expect(deltas[1]).toEqual({ type: "stream", delta: "world", boundary: true });
    expect(activeChats.get("s-order")!.streamText).toBe("hello \n\nworld");
  });

  it("an error replays where it came, after all that came before it, and each part keeps its own text", () => {
    const { onEvent } = buildManager().startChat("s-error-order");
    const error = { type: "error", message: "boom" } as ServerEvent;
    const approval = { type: "approval_requested", approvalId: "a1", toolName: "bash", context: "c", argsPreview: "p" } as ServerEvent;
    onEvent(delta("one"));
    onEvent(approval);
    onEvent(error);
    onEvent(delta("two"));
    onEvent(toolStart);
    onEvent(delta("three lost"));
    // The step is taken back: the whole reply, and what a phone holds since the error.
    onEvent({ type: "stream", replace: true, text: "one\n\ntwo\n\nthree", sinceError: "twothree" } as ServerEvent);
    onEvent({ type: "done" } as ServerEvent);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-error-order");
    expect(frames().map((f) => f.event).filter((e) => !(e as { replace?: boolean }).replace)).toEqual([
      { type: "stream", delta: "one" }, approval, error,
      { type: "stream", delta: "two" }, toolStart, { type: "stream", delta: "three", boundary: true }, { type: "done" },
    ]);
  });

  it("text whose tool the trim dropped still opens a paragraph", () => {
    const { onEvent } = buildManager().startChat("s-trimmed-gap");
    onEvent(delta("one"));
    onEvent({ ...toolStart, toolCallId: "early" } as ServerEvent);
    onEvent(delta("two"));
    for (let i = 0; i < 600; i++) onEvent({ type: "approval_resolved", approvalId: `a${i}`, toolName: "bash", approved: true } as ServerEvent);
    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-trimmed-gap");
    expect(laneTextFromReplay(frames(), "stream")).toBe("one\n\ntwo");
  });

  it("a turn cleans its reply before the chat is ended from outside it", () => {
    const chat = buildManager().startChat("s-before-end", () => chat.onEvent({ type: "stream", replace: true, text: "clean", repair: true }));
    chat.onEvent(delta("clean<think>"));
    terminateChat("s-before-end", { abort: false, errorMessage: "" });
    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-before-end");
    expect(laneTextFromReplay(frames(), "stream")).toBe("clean");
    expect(frames().at(-1)?.event?.type).toBe("done");
  });

  it("a tool's events the trim dropped leave the replay whole, and the rest are told once, in place", () => {
    const { onEvent } = buildManager().startChat("s-many-tools");
    for (let i = 0; i < 300; i++) {
      onEvent({ ...toolStart, toolCallId: `t${i}` } as ServerEvent);
      onEvent({ ...toolEnd, toolCallId: `t${i}` } as ServerEvent);
    }
    onEvent(delta("done"));
    const chat = activeChats.get("s-many-tools")!;
    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-many-tools");
    const tools = frames().map(f => f.event as ServerEvent).filter(e => e.type.startsWith("tool_"));
    expect(tools).toEqual(chat.events);
    expect(chat.runs).toHaveLength(chat.events.length + 1);
    expect(frames().at(-1)!.event).toMatchObject({ type: "stream", delta: "done" });
  });

  it("(e) terminateChat's error + done end up in the replay, after the text", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-stop");
    onEvent(delta("partial answer"));
    // abort:false = failChat's transport-terminal path; avoids the user-stop
    // side effects (turn-lock / self-edit teardown) irrelevant to buffering.
    const terminated = terminateChat("s-stop", { abort: false, errorMessage: "provider died" });
    expect(terminated).toBe(true);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-stop");
    const events = frames().map(f => f.event as { type: string; text?: string; message?: string; delta?: string });
    expect(events[0]).toMatchObject({ type: "stream", replace: true, text: "" });
    expect(events[1]).toMatchObject({ type: "stream", delta: "partial answer" });
    expect(events[2]).toMatchObject({ type: "error", message: "provider died" });
    expect(events[3]).toMatchObject({ type: "done" });
  });

  it("replace-to-EMPTY still replays exactly one corrective {replace, text:''}", () => {
    // The tool-call-from-text extractor (chat-runner/event-pump.ts) replaces
    // with "" when the model's whole visible text was tool-call JSON. A
    // client that blipped after streaming that JSON needs the empty replace
    // on replay to wipe the stale JSON — otherwise `done` persists it. So
    // the replay gate is sawStream, never streamText truthiness (skeptic
    // catch, 2026-07-13).
    const m = buildManager();
    const { onEvent } = m.startChat("s-empty-replace");
    onEvent(delta('{"tool":"web_search","args":{}}'));
    onEvent({ type: "stream", replace: true, text: "" } as ServerEvent);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-empty-replace");
    const streamFrames = frames().filter(f => f.event?.type === "stream");
    expect(streamFrames).toHaveLength(1);
    expect(streamFrames[0].event).toMatchObject({ replace: true, text: "" });
    expect(streamFrames[0]._replay).toBe(true);
  });

  it("(g) second startChat on a live session overwrites WITHOUT terminating the old turn", () => {
    // 2026-07-13 audit F8 + skeptic finding: startChat must NOT terminate a
    // live entry. The caller holds the session's turn lock (lock-then-
    // startChat invariant, orchestrator.ts:162) and terminateChat's abort
    // releases that lock by sessionId — it would kill the NEW turn; and
    // delegation-handoff.ts legitimately overlaps a live committing turn
    // whose closure must keep broadcasting. Warn-and-overwrite is the
    // contract; the identity-guarded sweeps protect the new entry.
    const m = buildManager();
    m.startChat("s-dup");
    const oldChat = activeChats.get("s-dup")!;
    expect(oldChat.done).toBe(false);

    m.startChat("s-dup");

    // Old turn untouched: not aborted, not marked done, no terminal buffered.
    expect(oldChat.abortController.signal.aborted).toBe(false);
    expect(oldChat.done).toBe(false);
    expect(oldChat.events.some(e => e.type === "done")).toBe(false);
    // The map holds the NEW live entry, not the old one.
    const newChat = activeChats.get("s-dup")!;
    expect(newChat).not.toBe(oldChat);
    expect(newChat.done).toBe(false);
  });

  it("(h) a stale natural-done sweep cannot reap a successor turn's entry", () => {
    // Identity-guard half of F8: onEvent's done-branch sweep used to delete
    // by sessionId unconditionally, so the OLD turn's 5-minute timer reaped
    // the NEW turn registered on the same session.
    vi.useFakeTimers();
    try {
      const m = buildManager();
      const { onEvent } = m.startChat("s-sweep");
      onEvent({
        type: "done",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      } as ServerEvent);
      expect(activeChats.get("s-sweep")!.done).toBe(true);

      // New turn registers on the same session before the old sweep fires
      // (old entry is done, so startChat's overwrite warning doesn't fire).
      m.startChat("s-sweep");
      const newChat = activeChats.get("s-sweep")!;
      expect(newChat.done).toBe(false);

      vi.advanceTimersByTime(5 * 60 * 1000);

      // New entry SURVIVES the old turn's sweep.
      expect(activeChats.get("s-sweep")).toBe(newChat);
    } finally {
      vi.useRealTimers();
    }
  });

  it("(i) chat_op_started replays BEFORE the wipe; text before trailing error/done", () => {
    // The client wipes per-turn scratch on a done→streaming transition
    // (chat-stream-reducer.js 'chat_op_started'). Chronologically op_started
    // precedes all stream text, but it's buffered in chat.events while the
    // text replays up front — replaying it AFTER the text made the wipe
    // destroy the just-replayed content on same-tab reconnects. Pin the
    // partition: op_started first, then the wipe + runs, then the rest in
    // order (text still ahead of error/done so the wipe can't eat them).
    const m = buildManager();
    const { onEvent } = m.startChat("s-op-order");
    onEvent({ type: "chat_op_started", opId: "op-1" } as ServerEvent);
    onEvent(delta("partial "));
    onEvent(toolStart);
    onEvent(delta("answer"));
    onEvent(toolEnd);
    terminateChat("s-op-order", { abort: false, errorMessage: "provider died" });

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-op-order");
    const types = frames().map(f => (f.event as { type: string }).type);
    expect(types).toEqual(["chat_op_started", "stream", "stream", "tool_start", "stream", "tool_end", "error", "done"]);
    expect(laneTextFromReplay(frames(), "stream")).toBe("partial answer");
  });

  it("sends no stream frame when nothing was streamed (tool-only turn)", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-notext");
    onEvent(toolStart);
    onEvent(toolEnd);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-notext");
    const types = frames().map(f => (f.event as { type: string }).type);
    expect(types).toEqual(["tool_start", "tool_end"]);
  });
});

describe("reasoning accumulator mirrors the stream lane", () => {
  // Sibling gap to the stream trim-truncation fix: `reasoning` deltas are
  // per-token (event-pump.ts), so buffering them in chat.events (a) blew the
  // 500/400 trim on any long thinking phase and EVICTED buffered tool events
  // from replays, and (b) double-counted on reconnect — the client APPENDS
  // replayed reasoning deltas onto the text it already holds. The fix folds
  // them into chat.reasoningText / chat.runs and replays wipe + run deltas.
  const reasoning = (d: string): ServerEvent => ({ type: "reasoning", delta: d });

  it("(a) 600 reasoning deltas stay out of chat.events; buffered tool events survive; replay carries the full text", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-think");
    // Tool events land BEFORE the thinking flood — under the old buffering
    // the 600 deltas trimmed them out of the replay window (the eviction
    // bug this fixes).
    onEvent(toolStart);
    onEvent(toolEnd);
    let full = "";
    for (let i = 0; i < 600; i++) {
      const d = `r${i} `;
      full += d;
      onEvent(reasoning(d));
    }
    const chat = activeChats.get("s-think")!;
    expect(chat.events.some(e => e.type === "reasoning")).toBe(false);
    expect(chat.events).toHaveLength(2); // just the tool pair — no trim pressure

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-think");
    expect(laneTextFromReplay(frames(), "reasoning")).toBe(full);
    // Uninterrupted deltas merge into one run: wipe + one delta.
    const reasoningFrames = frames().filter(f => f.event?.type === "reasoning");
    expect(reasoningFrames).toHaveLength(2);
    expect(reasoningFrames[0].event).toMatchObject({ replace: true, text: "" });
    expect(reasoningFrames[1].event).toMatchObject({ delta: full });
    expect(reasoningFrames.every(f => f._replay)).toBe(true);
    // The eviction half: the tool cards still replay, before the text after them.
    const types = frames().map(f => (f.event as { type: string }).type);
    expect(types).toEqual(["reasoning", "tool_start", "tool_end", "reasoning"]);
  });

  it("(b) frame order: op_started → wipes → runs in ARRIVAL order → rest; interleave preserved", () => {
    // op_started must precede both wipes — the client's done→streaming
    // scratch wipe (chat-stream-reducer.js 'chat_op_started') resets content
    // AND reasoning, and has to run before either refill. The runs then
    // replay in cross-lane ARRIVAL order — this is what lets the client's
    // block timeline reconstruct thinking→text→thinking→text instead of
    // two flattened lane blobs (the 2026-07-16 wall-of-thinking fix).
    const m = buildManager();
    const { onEvent } = m.startChat("s-think-order");
    onEvent({ type: "chat_op_started", opId: "op-r" } as ServerEvent);
    onEvent(reasoning("let me check "));
    onEvent(delta("partial "));
    onEvent(reasoning("the docs"));
    onEvent(toolStart);
    onEvent(delta("answer"));
    onEvent(toolEnd);
    terminateChat("s-think-order", { abort: false, errorMessage: "provider died" });

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-think-order");
    const types = frames().map(f => (f.event as { type: string }).type);
    expect(types).toEqual([
      "chat_op_started",
      "stream", "reasoning",                      // per-lane wipes
      "reasoning", "stream", "reasoning", "tool_start", "stream", // runs, arrival order
      "tool_end", "error", "done",
    ]);
    const runs = frames().slice(3, 8).map(f => f.event as Record<string, unknown>).filter(e => e.type !== "tool_start");
    expect(runs[0]).toMatchObject({ type: "reasoning", delta: "let me check " });
    expect(runs[1]).toMatchObject({ type: "stream", delta: "partial " });
    expect(runs[2]).toMatchObject({ type: "reasoning", delta: "the docs" });
    // Post-tool run is boundary-stamped, its text as it was sent.
    expect(runs[3]).toMatchObject({ type: "stream", delta: "answer", boundary: true });
    expect(laneTextFromReplay(frames(), "reasoning")).toBe("let me check the docs");
    expect(laneTextFromReplay(frames(), "stream")).toBe("partial answer");
  });

  it("(c) a turn with no reasoning sends no reasoning frame", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-no-think");
    onEvent(delta("plain answer"));
    onEvent(toolStart);
    onEvent(toolEnd);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-no-think");
    expect(frames().some(f => f.event?.type === "reasoning")).toBe(false);
    const types = frames().map(f => (f.event as { type: string }).type);
    expect(types).toEqual(["stream", "stream", "tool_start", "tool_end"]);
  });

  it("(d) a consumed mid-turn inject replays as inject_consumed WITH the message, at its timeline position", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-inject");
    onEvent(delta("working on it "));
    // drainInjectsIntoTurn records the inject at consumption time.
    recordInjectRun("s-inject", "inj-1", "actually make it blue");
    onEvent(delta("switching to blue"));

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-inject");
    const evs = frames().map(f => f.event as Record<string, unknown>);
    expect(evs[0]).toMatchObject({ type: "stream", replace: true, text: "" });
    expect(evs[1]).toMatchObject({ type: "stream", delta: "working on it " });
    expect(evs[2]).toMatchObject({ type: "inject_consumed", injectId: "inj-1", message: "actually make it blue" });
    // Text after the inject starts a NEW run (boundary), never merges into
    // the pre-inject run — the inject visually splits the answer.
    expect(evs[3]).toMatchObject({ type: "stream", delta: "switching to blue", boundary: true });
    expect(laneTextFromReplay(frames(), "stream")).toBe("working on it switching to blue");
  });
});

describe("op_heartbeat keepalive (2026-07-13 audit I3)", () => {
  // A single long tool call (build, npm install) emits nothing for 60s+, so
  // the client's stuck-stream watchdog (public/js/chat-ws.js, 60s threshold
  // on lastActivityMs) fired reconnect_op replays against healthy turns. The
  // manager now broadcasts a lightweight op_heartbeat every 20s while the
  // turn is live; chat-stream-store.js applyEvent's default case bumps
  // lastActivityMs for any event type, so no client changes are needed.
  const doneEvent: ServerEvent = {
    type: "done",
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  } as ServerEvent;

  const heartbeatFrames = (frames: Frame[]) =>
    frames.filter(f => f.event?.type === "op_heartbeat");

  beforeEach(() => {
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });

  it("(a) live chat + subscribed client → one heartbeat at 20s, more after", () => {
    const m = buildManager();
    m.startChat("s-hb");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb"]));

    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames())).toHaveLength(1);
    expect(frames().at(-1)).toMatchObject({ type: "event", sessionId: "s-hb" });

    vi.advanceTimersByTime(60_000);
    expect(heartbeatFrames(frames())).toHaveLength(4);
  });

  it("(b) after done, advancing time produces no further heartbeats", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-hb-done");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb-done"]));

    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames())).toHaveLength(1);

    onEvent(doneEvent);
    vi.advanceTimersByTime(120_000);
    expect(heartbeatFrames(frames())).toHaveLength(1);
  });

  it("(c) an overwritten entry's interval self-clears via the identity check", () => {
    const m = buildManager();
    // Old turn stays live (done:false) — only the identity check can stop
    // its interval once a successor overwrites the map entry.
    m.startChat("s-hb-dup");
    const { onEvent: onNew } = m.startChat("s-hb-dup");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb-dup"]));

    // Finish the NEW turn; any heartbeat after this can only come from the
    // OLD interval failing to self-clear.
    onNew(doneEvent);
    vi.advanceTimersByTime(120_000);
    expect(heartbeatFrames(frames())).toHaveLength(0);
  });

  it("(e) a leaked entry (done never lands) stops heartbeating at the lifetime cap", () => {
    // Backstop for entry-leak paths (2026-07-13 audit, skeptic finding):
    // e.g. emitTurnError bypassing onEvent leaves done=false forever. Without
    // the cap the immortal heartbeat would keep the client's activity clock
    // fresh and mask the phantom stream from the watchdog indefinitely.
    const CAP = 4 * 60 * 60 * 1000;
    const m = buildManager();
    m.startChat("s-hb-leak");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb-leak"]));

    // Heartbeats flow normally while under the cap.
    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames())).toHaveLength(1);

    // Run out the rest of the cap, then measure a 10-minute window past it:
    // not a single further heartbeat.
    vi.advanceTimersByTime(CAP - 20_000);
    const atCap = heartbeatFrames(frames()).length;
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(heartbeatFrames(frames())).toHaveLength(atCap);
    // The entry itself is still leaked (done never landed) — the cap only
    // silences the keepalive so the client watchdog can recover the session.
    expect(activeChats.get("s-hb-leak")!.done).toBe(false);
  });

  it("(f) a beat during a running tool names the op AND the tool, past a finished sibling", () => {
    // The payload half (C4.1). A payload-free beat only says "something is
    // alive": the client's reducer default case bumps lastActivityMs and
    // deliberately not lastContentMs, so 20s of silence carried zero
    // information about WHAT the turn was doing. The beat now reports the
    // running tool, derived from the buffered events the entry already holds.
    //
    // Teeth on the derivation itself: tool batches run CONCURRENTLY
    // (chat-tool-dispatcher.dispatchBatch), so the NEWEST tool_* event is not
    // the answer — a quick sibling's tool_end lands while the long call the
    // beat exists to describe is still running.
    const m = buildManager();
    const { onEvent } = m.startChat("s-hb-tool");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb-tool"]));

    const opStarted: ServerEvent = { type: "chat_op_started", opId: "op-hb" };
    const longStart: ServerEvent = { type: "tool_start", toolName: "bash", toolCallId: "c1", args: {} };
    const quickStart: ServerEvent = { type: "tool_start", toolName: "read_file", toolCallId: "c2", args: {} };
    const quickEnd: ServerEvent = { type: "tool_end", toolName: "read_file", toolCallId: "c2", result: "ok", allowed: true };
    const longEnd: ServerEvent = { type: "tool_end", toolName: "bash", toolCallId: "c1", result: "built", allowed: true };

    onEvent(opStarted);
    onEvent(longStart);
    onEvent(quickStart);
    onEvent(quickEnd);

    vi.advanceTimersByTime(20_000);
    const beats = heartbeatFrames(frames());
    expect(beats).toHaveLength(1);
    expect(beats[0].event).toEqual({
      type: "op_heartbeat", opId: "op-hb", phase: "tool", activeTool: "bash",
    });

    // Once the long call closes there is no tool to name — and the manager
    // must not keep reporting a stale one, nor resurrect the pre-tool lane
    // (a tool landed since the last text, so the tail run is history).
    onEvent(longEnd);
    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames()).at(-1)!.event).toEqual({ type: "op_heartbeat", opId: "op-hb" });
  });

  it("(g) between tools, the beat reports the lane the turn is writing", () => {
    // The other half of "what is it doing": with no tool in flight the beat
    // names the lane of the run the turn last appended to, so a long silent
    // stretch mid-answer reads as text vs thinking instead of just alive.
    const m = buildManager();
    const { onEvent } = m.startChat("s-hb-lane");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb-lane"]));

    const opStarted: ServerEvent = { type: "chat_op_started", opId: "op-lane" };
    onEvent(opStarted);
    onEvent(delta("writing the answer"));
    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames()).at(-1)!.event).toEqual({
      type: "op_heartbeat", opId: "op-lane", phase: "stream",
    });

    onEvent({ type: "reasoning", delta: "wait, check the docs" } as ServerEvent);
    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames()).at(-1)!.event).toEqual({
      type: "op_heartbeat", opId: "op-lane", phase: "reasoning",
    });
  });

  it("(h) a beat with nothing to report still fires, and fires BARE", () => {
    // Regression guard on the keepalive's original job. A channel outside a
    // canonical turn (the delegation ack emits no chat_op_started) knows no
    // op, no lane and no tool — it must still beat, or the client's 60s
    // stuck-stream watchdog fires reconnect_op against a healthy turn. And
    // the frame must stay bare: undefined fields never reach the wire, so the
    // reducer's default-case path (chat-stream-reducer.js) sees exactly the
    // payload-free event it has always handled.
    const m = buildManager();
    m.startChat("s-hb-bare");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb-bare"]));

    vi.advanceTimersByTime(20_000);
    const beats = heartbeatFrames(frames());
    expect(beats).toHaveLength(1);
    expect(beats[0].event).toEqual({ type: "op_heartbeat" });
    // Teeth the wire frame alone cannot give this (skeptic finding 3):
    // JSON.stringify erases `undefined` keys, so a regression that assigned
    // phase/activeTool unconditionally would still serialize bare and this
    // test would still pass. Assert the OBJECT the manager builds.
    expect(Object.keys(heartbeatEvent(activeChats.get("s-hb-bare")!))).toEqual(["type"]);
  });

  it("(j) a long tool call's own tool_progress flood cannot evict its tool_start", () => {
    // Skeptic repro (2026-07-28), the keepalive's OWN headline case.
    // shell-tool.ts throttles progress to one per PROGRESS_INTERVAL_MS=500ms,
    // so ~4.2 minutes into a single bash/build_app the 500/400 buffer trim
    // evicted the call's own tool_start: the beat silently degraded to a bare
    // frame for the rest of the build — "working" right up until it read as
    // nothing — and the replay lost the tool card with it (a tool_progress
    // with no tool_start renders nothing client-side). A progress line is a
    // SNAPSHOT, not history, so only the latest per call is buffered.
    const m = buildManager();
    const { onEvent } = m.startChat("s-hb-flood");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb-flood"]));

    onEvent({ type: "chat_op_started", opId: "op-flood" } as ServerEvent);
    onEvent({ type: "tool_start", toolName: "bash", toolCallId: "c1", args: {} } as ServerEvent);
    for (let i = 0; i < 600; i++) {
      onEvent({ type: "tool_progress", toolName: "bash", toolCallId: "c1", message: `line ${i}` } as ServerEvent);
    }

    const chat = activeChats.get("s-hb-flood")!;
    expect(chat.events.map(e => e.type)).toEqual(["chat_op_started", "tool_start", "tool_progress"]);
    expect(chat.events.at(-1)).toMatchObject({ message: "line 599" });

    // Deep into the build the beat still names what the turn is inside.
    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames()).at(-1)!.event).toEqual({
      type: "op_heartbeat", opId: "op-flood", phase: "tool", activeTool: "bash",
    });

    // Same eviction cost a reconnecting client the tool card entirely.
    const late = makeWs();
    replayBufferedEvents(late.ws, "s-hb-flood");
    expect(late.frames().map(f => (f.event as { type: string }).type))
      .toEqual(["chat_op_started", "tool_start", "tool_progress"]);
  });

  it("(k) concurrent calls each keep their OWN latest progress, in their own slot", () => {
    // Coalescing is per CALL, not per tool name: two live cards must not
    // overwrite each other's progress, and the id-less emitters
    // (build-app-spawn.ts, static-build-run.ts) fall back to the tool name.
    // Slot order is preserved so the replayed timeline still reads
    // start → progress in the order the calls actually began.
    const m = buildManager();
    const { onEvent } = m.startChat("s-hb-multi");

    onEvent({ type: "tool_start", toolName: "bash", toolCallId: "c1", args: {} } as ServerEvent);
    onEvent({ type: "tool_start", toolName: "build_app", args: {} } as ServerEvent);
    onEvent({ type: "tool_progress", toolName: "bash", toolCallId: "c1", message: "b1" } as ServerEvent);
    onEvent({ type: "tool_progress", toolName: "build_app", message: "s1" } as ServerEvent);
    onEvent({ type: "tool_progress", toolName: "bash", toolCallId: "c1", message: "b2" } as ServerEvent);
    onEvent({ type: "tool_progress", toolName: "build_app", message: "s2" } as ServerEvent);

    const chat = activeChats.get("s-hb-multi")!;
    expect(chat.events.map(e => e.type))
      .toEqual(["tool_start", "tool_start", "tool_progress", "tool_progress"]);
    expect(chat.events[2]).toMatchObject({ toolCallId: "c1", message: "b2" });
    expect(chat.events[3]).toMatchObject({ toolName: "build_app", message: "s2" });
  });

  it("(l) a tool_start whose tool_end never arrives stops being reported once text resumes", () => {
    // Skeptic repro (2026-07-28). A tool_end can be lost outright:
    // audit-tool-call.ts emits it only AFTER evaluateThreat / applyBudget /
    // firePostHook (USER-configured) / recordUsage, and a throw in any of
    // those skips the emit while chat-tool-dispatcher's catch hands the model
    // an error result and the turn CONTINUES. Reading the buffer alone, every
    // later beat kept naming that dead tool for the rest of the turn — while
    // the turn was streaming its answer AND while it was reasoning.
    const m = buildManager();
    const { onEvent } = m.startChat("s-hb-orphan");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-hb-orphan"]));

    onEvent({ type: "chat_op_started", opId: "op-orphan" } as ServerEvent);
    onEvent({ type: "tool_start", toolName: "bash", toolCallId: "c1", args: {} } as ServerEvent);

    // Nothing has happened since the start — naming it is honest.
    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames()).at(-1)!.event).toEqual({
      type: "op_heartbeat", opId: "op-orphan", phase: "tool", activeTool: "bash",
    });

    // The turn writes again: proof the tool phase is over, tool_end or not.
    onEvent(delta("here is the answer"));
    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames()).at(-1)!.event).toEqual({
      type: "op_heartbeat", opId: "op-orphan", phase: "stream",
    });

    onEvent({ type: "reasoning", delta: "double-checking" } as ServerEvent);
    vi.advanceTimersByTime(20_000);
    expect(heartbeatFrames(frames()).at(-1)!.event).toEqual({
      type: "op_heartbeat", opId: "op-orphan", phase: "reasoning",
    });
  });

  it("(d) heartbeats never land in chat.events (no replay noise)", () => {
    const m = buildManager();
    m.startChat("s-hb-buf");
    const { ws } = makeWs();
    clients.set(ws, new Set(["s-hb-buf"]));

    vi.advanceTimersByTime(60_000);
    const chat = activeChats.get("s-hb-buf")!;
    expect(chat.events.some(e => (e as { type: string }).type === "op_heartbeat")).toBe(false);
    expect(chat.events).toHaveLength(0);
  });
});

describe("delta coalescing (2026-07-13 audit I2)", () => {
  // The token hot path used to broadcast every stream/reasoning delta
  // immediately — one JSON.stringify + N ws.sends per token. onEvent now
  // holds delta text in one ordered queue per chat (held-text.ts) and sends it
  // on a 30ms timer (~33 paints/sec) or at once before ANY non-delta event,
  // so the client-visible order is unchanged while per-token overhead drops
  // ~10x. Accumulators stay synchronous — only the broadcast is deferred.
  const reasoning = (d: string): ServerEvent => ({ type: "reasoning", delta: d });
  const doneEvent: ServerEvent = {
    type: "done",
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  } as ServerEvent;

  const eventFrames = (frames: Frame[]) => frames.filter(f => f.type === "event");

  beforeEach(() => {
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });

  it("(a) three deltas within 30ms broadcast as ONE coalesced stream frame", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-co");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-co"]));

    onEvent(delta("a "));
    onEvent(delta("b "));
    onEvent(delta("c"));
    // Nothing on the wire before the window closes.
    expect(eventFrames(frames())).toHaveLength(0);

    vi.advanceTimersByTime(30);
    const evs = eventFrames(frames());
    expect(evs).toHaveLength(1);
    expect(evs[0].event).toMatchObject({ type: "stream", delta: "a b c" });
    // The accumulator was never deferred.
    expect(activeChats.get("s-co")!.streamText).toBe("a b c");
  });

  it("(b) a non-delta event flushes pending deltas FIRST (stream then tool_start)", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-co-tool");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-co-tool"]));

    onEvent(delta("searching"));
    onEvent(toolStart); // synchronous flush-then-broadcast — no timer needed
    const types = eventFrames(frames()).map(f => (f.event as { type: string }).type);
    expect(types).toEqual(["stream", "tool_start"]);
    expect(eventFrames(frames())[0].event).toMatchObject({ delta: "searching" });

    // The window is now empty: the timer must not re-send anything.
    vi.advanceTimersByTime(60);
    expect(eventFrames(frames())).toHaveLength(2);
  });

  it("(c) pending deltas flush before the done frame", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-co-done");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-co-done"]));

    onEvent(delta("tail text"));
    onEvent(doneEvent);
    const evs = eventFrames(frames()).filter(f => f.event?.type !== "op_heartbeat");
    expect(evs.map(f => (f.event as { type: string }).type)).toEqual(["stream", "done"]);
    expect(evs[0].event).toMatchObject({ delta: "tail text" });
  });

  it("(d) interleaved stream/reasoning deltas flush in arrival order, merged per run", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-co-lanes");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-co-lanes"]));

    onEvent(reasoning("think "));
    onEvent(reasoning("hard"));
    onEvent(delta("answer "));
    onEvent(delta("text"));
    onEvent(reasoning(" more"));
    vi.advanceTimersByTime(30);

    // Three runs — consecutive same-lane deltas merged, inter-lane order kept.
    const evs = eventFrames(frames()).map(f => f.event as { type: string; delta: string });
    expect(evs).toEqual([
      { type: "reasoning", delta: "think hard", seq: 1 },
      { type: "stream", delta: "answer text", seq: 2 },
      { type: "reasoning", delta: " more", seq: 3 },
    ]);
  });

  it("(e) terminateChat mid-window sends the tail before the end: no late delta after done", () => {
    // terminateChat bypasses onEvent (pushes error/done into chat.events +
    // broadcasts directly). A tail sent after the client processed done would
    // append to a parked bubble with anchor -1, and it used to be dropped: the
    // words said before a Stop go out before it (held-text.ts).
    const m = buildManager();
    const { onEvent } = m.startChat("s-co-stop");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-co-stop"]));

    onEvent(delta("partial "));
    onEvent(delta("tail"));
    terminateChat("s-co-stop", { abort: false, errorMessage: "stopped" });
    const beforeTimer = eventFrames(frames()).map(f => (f.event as { type: string }).type);
    expect(beforeTimer).toEqual(["stream", "error", "done"]);
    expect(eventFrames(frames())[0].event).toMatchObject({ delta: "partial tail" });

    vi.advanceTimersByTime(60);
    expect(eventFrames(frames())).toHaveLength(3);
    // The accumulator (what replay serves) holds the same text.
    expect(activeChats.get("s-co-stop")!.streamText).toBe("partial tail");
  });

  it("(f) a stream replace is non-delta: pending flushes first, then the replace", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-co-replace");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-co-replace"]));

    onEvent(delta('{"tool":"x"}'));
    onEvent({ type: "stream", replace: true, text: "" } as ServerEvent);
    const evs = eventFrames(frames()).map(f => f.event as Record<string, unknown>);
    expect(evs).toEqual([
      { type: "stream", delta: '{"tool":"x"}', seq: 1 },
      { type: "stream", replace: true, text: "", seq: 2 },
    ]);
  });
});

describe("backpressure guard on delta broadcasts (2026-07-13 audit I2)", () => {
  // A hung/slow client never drains its socket, so per-token sends buffer
  // unboundedly in this process. broadcastToSession now skips DELTA-shaped
  // stream/reasoning frames for any socket with bufferedAmount over 1MB;
  // replace/terminal/tool frames are never dropped, and the watchdog
  // replay's replace repairs the dropped text.
  beforeEach(() => {
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });

  it("a backed-up socket receives tool_start but not the delta; a healthy one gets both", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-bp");
    const slow = makeWs(1_000_001); // just over BACKPRESSURE_MAX_BUFFERED
    const fast = makeWs(0);
    clients.set(slow.ws, new Set(["s-bp"]));
    clients.set(fast.ws, new Set(["s-bp"]));

    onEvent(delta("token"));
    vi.advanceTimersByTime(30); // close the coalescing window
    onEvent(toolStart);

    const slowTypes = slow.frames().map(f => (f.event as { type: string }).type);
    const fastTypes = fast.frames().map(f => (f.event as { type: string }).type);
    expect(slowTypes).toEqual(["tool_start"]);
    expect(fastTypes).toEqual(["stream", "tool_start"]);
  });

  it("replace and terminal frames are never dropped, even on a backed-up socket", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-bp-replace");
    const slow = makeWs(50_000_000);
    clients.set(slow.ws, new Set(["s-bp-replace"]));

    onEvent(delta("draft"));
    onEvent({ type: "stream", replace: true, text: "final" } as ServerEvent);
    terminateChat("s-bp-replace", { abort: false, errorMessage: "provider died" });

    const types = slow.frames()
      .filter(f => f.type === "event")
      .map(f => (f.event as { type: string }).type + ("replace" in (f.event ?? {}) ? ":replace" : ""));
    // The buffered delta was flushed by the replace but dropped at the socket;
    // the replace itself and the terminals all got through.
    expect(types).toEqual(["stream:replace", "error", "done"]);
  });
});

describe("failChatIfCurrent identity guard (2026-07-13 audit, skeptic round 2)", () => {
  // Wedge clobber: T1's provider ignores its abort >5s, T2's
  // tryAcquireOrReplace force-releases the lock and T2's startChat overwrites
  // the map entry. Minutes later T1 un-wedges, throws, and its terminal net
  // fires. A bare failChat would find T2's LIVE entry and mark it done —
  // T2's remaining events all drop on the onEvent done-guard, Stop no-ops,
  // and the client sees done mid-stream. The token (the entry's own
  // AbortController, startChat's `.abort` return) pins the terminate to the
  // caller's OWN entry.
  const doneEvent: ServerEvent = {
    type: "done",
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  } as ServerEvent;

  it("an overwritten turn's token cannot terminate the successor's live entry", () => {
    const m = buildManager();
    const t1 = m.startChat("s-guard"); // the turn that will wedge
    const t2 = m.startChat("s-guard"); // successor overwrites the slot

    // T1's late error path: refused — successor owns the sessionId now.
    expect(m.failChatIfCurrent("s-guard", t1.abort, "")).toBe(false);
    const current = activeChats.get("s-guard")!;
    expect(current.abortController).toBe(t2.abort); // still T2's entry
    expect(current.done).toBe(false);               // still live + stoppable
    expect(current.events.some(e => e.type === "done")).toBe(false); // no buffered terminal

    // The rightful owner's token DOES terminate it (buffered terminal done).
    expect(m.failChatIfCurrent("s-guard", t2.abort, "")).toBe(true);
    expect(current.done).toBe(true);
    expect(current.events.some(e => e.type === "done")).toBe(true);
  });

  it("no-ops on an entry that already went done through onEvent (happy-path net)", () => {
    const m = buildManager();
    const t = m.startChat("s-guard-done");
    t.onEvent(doneEvent);
    expect(m.failChatIfCurrent("s-guard-done", t.abort, "")).toBe(false);
  });

  it("no-ops when the entry is gone entirely", () => {
    const m = buildManager();
    expect(m.failChatIfCurrent("s-guard-missing", new AbortController(), "")).toBe(false);
    expect(activeChats.has("s-guard-missing")).toBe(false);
  });
});

describe("op attribution on live envelopes", () => {
  // Every live envelope used to be `{type:"event", sessionId, event}` with no
  // op on it, so a client holding a taken-over turn AND its replacement could
  // not tell whose frame it was reading — the dead turn's trailing deltas
  // rendered into the replacement's bubble. The per-turn channel learns its op
  // from its own chat_op_started and stamps it on everything it broadcasts;
  // the takeover also names the op it replaced, once, on that same frame.
  const eventFrames = (frames: Frame[]) => frames.filter(f => f.type === "event");

  beforeEach(() => {
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });

  it("stamps the owning op on live frames and names the op a takeover replaced", () => {
    const m = buildManager();
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-takeover"]));

    // Turn A announces its op, streams, and runs a tool.
    const a = m.startChat("s-takeover");
    a.onEvent({ type: "chat_op_started", opId: "op-A" } as ServerEvent);
    a.onEvent(delta("dead draft"));
    a.onEvent(toolStart); // non-delta → flushes the pending delta first

    // The user sends again: the replacement turn overwrites the live entry.
    const b = m.startChat("s-takeover");
    b.onEvent({ type: "chat_op_started", opId: "op-B" } as ServerEvent);
    b.onEvent(delta("live answer"));
    vi.advanceTimersByTime(30);

    // A's provider stream flushes one more delta after the takeover. The
    // manager keeps broadcasting it (overwriting the map entry never marks it
    // done) — it's the opId that lets the client retire it.
    a.onEvent(delta(" trailing"));
    vi.advanceTimersByTime(30);

    const evs = eventFrames(frames());
    expect(evs.filter(f => f.event?.type === "chat_op_started").map(f => f.event)).toEqual([
      { type: "chat_op_started", opId: "op-A" },
      { type: "chat_op_started", opId: "op-B", supersedes: "op-A" },
    ]);
    // Each turn counts its own text frames: the retired turn's late delta is
    // numbered 2 in A's sequence, not 2 in B's, so it can never read as the
    // replacement's next frame on a client that is still holding both.
    expect(evs.filter(f => f.event?.type === "stream").map(f => f.event)).toEqual([
      { type: "stream", delta: "dead draft", opId: "op-A", seq: 1 },
      { type: "stream", delta: "live answer", opId: "op-B", seq: 1 },
      { type: "stream", delta: " trailing", opId: "op-A", seq: 2 },
    ]);
    expect(evs.find(f => f.event?.type === "tool_start")!.event).toMatchObject({ opId: "op-A" });
    // Stamping is non-mutating — the caller's event object is untouched.
    expect(toolStart).not.toHaveProperty("opId");
  });

  it("the takeover replay carries `supersedes` too (it's buffered, not just sent)", () => {
    const m = buildManager();
    m.startChat("s-takeover-replay")
      .onEvent({ type: "chat_op_started", opId: "op-1" } as ServerEvent);
    m.startChat("s-takeover-replay")
      .onEvent({ type: "chat_op_started", opId: "op-2" } as ServerEvent);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-takeover-replay");
    // The successor entry owns the buffer, so the replay announces op-2 and
    // the takeover it performed — a reconnecting client retires op-1 too.
    expect(frames().map(f => f.event)).toEqual([
      { type: "chat_op_started", opId: "op-2", supersedes: "op-1" },
    ]);
  });

  it("leaves an envelope with no known op un-stamped", () => {
    const m = buildManager();
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-unstamped"]));

    // Fired outside any live turn (context_status during prepare).
    m.emit("s-unstamped", { type: "op_heartbeat" });
    // A channel whose turn never announces an op: the delegation ack runs
    // runAgentViaCanonical, which emits no chat_op_started.
    m.startChat("s-unstamped").onEvent(toolStart);

    const evs = eventFrames(frames());
    expect(evs).toHaveLength(2);
    for (const f of evs) expect(f.event).not.toHaveProperty("opId");
  });
});


/**
 * Text frames carry their position in the turn (2026-09-21).
 *
 * Delivery is not once-only. A socket the browser is still closing keeps
 * handing frames to onmessage alongside its replacement, and while the server
 * is stalled — 218s in the incident — that overlap lasts minutes. Every other
 * event class survives a double delivery because it has an identity the client
 * dedupes on; text had none, so the same delta appended twice and the reply
 * rendered on top of itself. These pin the stamp the client's guard relies on
 * (public/js/chat-stream-store.js isAppliedTextFrame).
 */
describe("text frames are stamped with their position in the turn", () => {
  const reasoningDelta = (d: string): ServerEvent => ({ type: "reasoning", delta: d });
  const eventFrames = (frames: Frame[]) => frames.filter(f => f.type === "event");
  const seqs = (frames: Frame[]) =>
    eventFrames(frames)
      .map(f => f.event as { type?: string; seq?: number })
      .filter(e => e.type === "stream" || e.type === "reasoning")
      .map(e => e.seq);

  beforeEach(() => {
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });

  it("numbers both lanes from one counter, in broadcast order", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-seq");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-seq"]));

    onEvent(reasoningDelta("thinking"));
    vi.advanceTimersByTime(30);
    onEvent(delta("answer"));
    vi.advanceTimersByTime(30);
    onEvent(reasoningDelta("more"));
    vi.advanceTimersByTime(30);

    // One timeline, so one sequence — a per-lane counter would let a
    // reasoning frame's number vouch for an unseen stream frame.
    expect(seqs(frames())).toEqual([1, 2, 3]);
  });

  it("stamps a replace as well — it is ordered against the deltas", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-seq-replace");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-seq-replace"]));

    onEvent(delta("draft"));
    onEvent({ type: "stream", replace: true, text: "clean" } as ServerEvent);
    vi.advanceTimersByTime(30);

    expect(seqs(frames())).toEqual([1, 2]);
  });

  it("does not stamp anything but the two text lanes", () => {
    const m = buildManager();
    const { onEvent } = m.startChat("s-seq-other");
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-seq-other"]));

    onEvent(toolStart);
    onEvent(toolEnd);
    vi.advanceTimersByTime(30);

    for (const f of eventFrames(frames())) expect(f.event).not.toHaveProperty("seq");
  });

  it("restarts the sequence for each turn", () => {
    const m = buildManager();
    const { ws, frames } = makeWs();
    clients.set(ws, new Set(["s-seq-turns"]));

    m.startChat("s-seq-turns").onEvent(delta("turn one"));
    vi.advanceTimersByTime(30);
    m.startChat("s-seq-turns").onEvent(delta("turn two"));
    vi.advanceTimersByTime(30);

    expect(seqs(frames())).toEqual([1, 1]);
  });

  it("replays the wipe at the turn's current position, and the runs unstamped", () => {
    // The wipe hands the reconnecting client a baseline that already accounts
    // for everything broadcast so far, so a copy still in flight on the socket
    // it is replacing is recognized as applied. The runs that rebuild the text
    // carry no position: they follow the wipe and are authoritative by order.
    const m = buildManager();
    const { onEvent } = m.startChat("s-seq-replay");
    const live = makeWs();
    clients.set(live.ws, new Set(["s-seq-replay"]));

    onEvent(delta("first "));
    vi.advanceTimersByTime(30);
    onEvent(delta("second"));
    vi.advanceTimersByTime(30);

    const { ws, frames } = makeWs();
    replayBufferedEvents(ws, "s-seq-replay");
    const streamFrames = frames()
      .filter(f => f.event?.type === "stream")
      .map(f => f.event as { replace?: boolean; seq?: number; delta?: string });

    expect(streamFrames[0]).toMatchObject({ replace: true, text: "", seq: 2 });
    expect(streamFrames[1]).toMatchObject({ delta: "first second" });
    expect(streamFrames[1]).not.toHaveProperty("seq");
  });
});
