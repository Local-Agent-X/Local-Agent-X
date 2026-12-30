// The Send now frames over the chat socket: the offer on a queued message, said
// again after a subscribe, and the answer every tab hears.
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import type { SendNowFrame } from "../broker-transport/vendor/chat.js";
import { pushInject as queue, pushWaitingTurn, drainInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";
import { interruptStep, whileRunning } from "../agent-loop/step-interrupt.js";
import { clearChatHandlerPending, markChatHandlerPending, trackOpForSession, releaseOpFromSession } from "../ops/session-bridge.js";
import { getTurnRegistry, isStopping, releaseTurn } from "../session/turn-lock.js";
import { broadcastToSession } from "./broadcast.js";
import { setChatHandler } from "./chat-handler.js";
import { forgetMessage } from "./received-messages.js";
import { attachMessageRouter } from "./message-router.js";
import { clients } from "./state.js";

const CHAT = "chat-send-now";
const OP = "op_send_now_live";
type Frame = { type: string; sessionId?: string; event?: Record<string, unknown> };
/** The frame as the phone's contract has it. */
const sendNow = (injectId: string): SendNowFrame => ({ type: "send_now", sessionId: CHAT, injectId });
/** A message the owner typed, queued. */
const pushInject = (sessionId: string, text: string, id: string) => queue(sessionId, text, id, undefined, undefined, true);
const sockets: Array<{ close(): void }> = [];

async function tab(subscribed = true) {
  const frames: Frame[] = [];
  const subscriptions = new Set<string>();
  const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: (s: string) => { frames.push(JSON.parse(s)); } });
  clients.set(ws as never, subscriptions as never);
  sockets.push({ close: () => clients.delete(ws as never) });
  attachMessageRouter({ ws: ws as never, subscriptions, screen: null });
  const say = async (msg: object) => { ws.emit("message", Buffer.from(JSON.stringify(msg))); await new Promise((r) => setTimeout(r, 30)); };
  if (subscribed) await say({ type: "subscribe", sessionId: CHAT });
  return { say, types: () => frames.map((f) => f.type), events: (...types: string[]) => frames.filter((f) => f.type === "event" && f.sessionId === CHAT && types.includes(String(f.event?.type))).map((f) => f.event) };
}
const running = () => { getTurnRegistry().acquireTurn(CHAT, new AbortController(), "running"); trackOpForSession(OP, CHAT, "t"); };
const over: Array<() => void> = [];
const runs = (end: () => string | null) => { over.push(whileRunning(CHAT, end)); };

afterEach(() => {
  forgetMessage(CHAT, ["i1", "i2"]);
  for (const s of sockets.splice(0)) s.close();
  for (const end of over.splice(0)) end();
  interruptStep(CHAT); _resetInjectQueues(); releaseOpFromSession(OP); releaseTurn(CHAT);
});

describe("Send now over the chat socket", () => {
  it("offers a message the running turn is to read, and every tab hears that its step is interrupted", async () => {
    running();
    let ended = 0;
    runs(() => { ended++; return null; });
    const [a, b] = [await tab(), await tab()];
    await a.say({ type: "inject", sessionId: CHAT, message: "the other file", injectId: "i1" });
    for (const t of [a, b]) expect(t.events("inject_queued")).toEqual([{ type: "inject_queued", injectId: "i1", canSendNow: true }]);
    expect(ended).toBe(0);
    await a.say(sendNow("i1"));
    for (const t of [a, b]) expect(t.events("send_now_result")).toEqual([{ type: "send_now_result", injectId: "i1", state: "interrupting" }]);
    expect(ended).toBe(1);
    expect(isStopping(CHAT)).toBe(false);
    expect(drainInjects(CHAT).map((i) => i.id)).toEqual(["i1"]);
  });

  it("says which step must end first", async () => {
    running();
    runs(() => "x".repeat(80));
    const a = await tab();
    pushInject(CHAT, "hello", "i1");
    await a.say(sendNow("i1"));
    expect(a.events("send_now_result")).toEqual([{ type: "send_now_result", injectId: "i1", state: "after_step", step: "x".repeat(60) }]);
  });

  it("says that a step must end first without naming one nobody has words for", async () => {
    running();
    runs(() => "");
    const a = await tab();
    pushInject(CHAT, "hello", "i1");
    await a.say(sendNow("i1"));
    expect(a.events("send_now_result")).toEqual([{ type: "send_now_result", injectId: "i1", state: "after_step" }]);
  });

  it("does not offer what another agent queued, which no tab shows, but the owner's behind it", async () => {
    running();
    queue(CHAT, "a task from another chat", "theirs");
    pushInject(CHAT, "hello", "i1");
    expect((await tab()).events("inject_queued")).toEqual([{ type: "inject_queued", injectId: "i1", canSendNow: true }]);
  });

  it("answers for a message that was read, and interrupts nothing", async () => {
    running();
    let ended = 0;
    runs(() => { ended++; return null; });
    const a = await tab();
    for (const injectId of ["read-already", 7, ""]) await a.say({ type: "send_now", sessionId: CHAT, injectId });
    expect(a.events("send_now_result")).toEqual([{ type: "send_now_result", injectId: "read-already", state: "gone" }]);
    expect(ended).toBe(0);
  });

  it("offers again what is still queued after each subscribe, oldest first", async () => {
    running();
    for (const id of ["i1", "i2", "i3"]) pushInject(CHAT, id, id);
    const a = await tab();
    const offers = ["i1", "i2", "i3"].map((injectId) => ({ type: "inject_queued", injectId, canSendNow: true }));
    expect(a.events("inject_queued")).toEqual(offers);
    drainInjects(CHAT);
    pushInject(CHAT, "i4", "i4");
    await a.say({ type: "subscribe", sessionId: CHAT });
    expect(a.events("inject_queued")).toEqual([...offers, { type: "inject_queued", injectId: "i4", canSendNow: true }]);
  });

  it("offers again after a notice that makes a client let go, while the turn goes on", async () => {
    running();
    const a = await tab();
    for (const id of ["i1", "i2"]) await a.say({ type: "inject", sessionId: CHAT, message: id, injectId: id });
    broadcastToSession(CHAT, { type: "error", message: "adapter_retry: retrying (1/2)" });
    expect(a.events("error", "inject_queued").slice(-3)).toEqual([
      { type: "error", message: "adapter_retry: retrying (1/2)" },
      { type: "inject_queued", injectId: "i1", canSendNow: true }, { type: "inject_queued", injectId: "i2", canSendNow: true },
    ]);
    drainInjects(CHAT);
    broadcastToSession(CHAT, { type: "error", message: "adapter_retry: retrying (2/2)" });
    expect(a.events("error", "inject_queued").at(-1)?.type).toBe("error");
  });

  describe("for a message the owner's Stop held back", () => {
    const starts: string[] = [];
    const held = async () => {
      starts.length = 0;
      setChatHandler((_id, message, _files, meta) => { starts.push(`${message}${meta?.typed ? " (typed)" : ""}`); });
      running();
      const a = await tab();
      await a.say({ type: "inject", sessionId: CHAT, message: "the other file", injectId: "i1" });
      await a.say({ type: "stop", sessionId: CHAT });
      releaseOpFromSession(OP); releaseTurn(CHAT);
      return a;
    };
    const offerOfI1 = { type: "inject_queued", injectId: "i1", canSendNow: true };

    it("is offered with nothing running, at the end of a turn and after the snapshot, and starts as their own turn", async () => {
      const a = await held();
      const before = a.events("inject_queued").length;
      broadcastToSession(CHAT, { type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
      expect(a.events("done", "inject_queued").slice(-2).map((e) => e?.type)).toEqual(["done", "inject_queued"]);
      expect(a.events("inject_queued")).toHaveLength(before + 1);
      const b = await tab();
      expect(b.events("inject_queued")).toEqual([offerOfI1]);
      expect(b.types().indexOf("session_snapshot")).toBeLessThan(b.types().lastIndexOf("event"));
      expect(starts).toEqual([]);
      await b.say(sendNow("i1"));
      for (const t of [a, b]) expect(t.events("send_now_result", "inject_consumed")).toEqual([{ type: "send_now_result", injectId: "i1", state: "interrupting" }, { type: "inject_consumed", injectId: "i1" }]);
      expect(starts).toEqual(["the other file (typed)"]);
    });

    it("is read by a notice's turn that runs by then, whose step is ended", async () => {
      const a = await held();
      running();
      let ended = 0;
      runs(() => { ended++; return null; });
      await a.say(sendNow("i1"));
      expect(ended).toBe(1);
      expect(drainInjects(CHAT).map((i) => i.id)).toEqual(["i1"]);
    });

    it("goes on when they send it again, but not when a client does over a new link", async () => {
      const a = await held();
      const again = { type: "inject", sessionId: CHAT, message: "the other file", injectId: "i1" };
      const relinked = await tab();
      await relinked.say(again);
      expect(starts).toEqual([]);
      expect(relinked.events("inject_queued").at(-1)).toEqual(offerOfI1);
      await a.say(again);
      expect(starts).toEqual(["the other file (typed)"]);
    });
  });

  // A command is a turn of its own and no message a turn reads, but the owner
  // sees it wait like any other (review 2026-12-29: after a new link the phone
  // was told nothing of it, said "Not sent", and its Retry ran it twice).
  describe("for a slash command the owner's Stop held back", () => {
    const starts: string[] = [];
    const command = { type: "chat", sessionId: CHAT, message: "/tidy the notes", clientMessageId: "c1" };
    const offerOfC1 = { type: "inject_queued", injectId: "c1", canSendNow: true };
    const held = async () => {
      starts.length = 0;
      setChatHandler(async (_id, message, _files, _meta, place) => { await place.myTurn(); starts.push(message); });
      const a = await tab();
      markChatHandlerPending(CHAT); // a turn is being prepared
      await a.say(command);
      expect(starts).toEqual([]);
      await a.say({ type: "stop", sessionId: CHAT });
      clearChatHandlerPending(CHAT);
      await new Promise((r) => setTimeout(r, 30));
      expect(starts).toEqual([]);
      return a;
    };
    afterEach(() => forgetMessage(CHAT, ["c1"]));

    it("is offered at the Stop and after a new link, and starts as their own turn, once", async () => {
      const a = await held();
      expect(a.events("inject_queued")).toEqual([offerOfC1]);
      const b = await tab();
      expect(b.events("inject_queued")).toEqual([offerOfC1]);
      // The phone sends by itself what it is unsure of: told that it waits, not run.
      await b.say(command);
      expect(b.events("inject_queued").at(-1)).toEqual(offerOfC1);
      expect(starts).toEqual([]);
      await b.say(sendNow("c1"));
      await new Promise((r) => setTimeout(r, 30));
      for (const t of [a, b]) expect(t.events("send_now_result", "inject_consumed")).toEqual([{ type: "send_now_result", injectId: "c1", state: "interrupting" }, { type: "inject_consumed", injectId: "c1" }]);
      expect(starts).toEqual(["/tidy the notes"]);
      for (const t of [a, b]) await t.say(command);
      await b.say(sendNow("c1"));
      expect(b.events("send_now_result").at(-1)).toEqual({ type: "send_now_result", injectId: "c1", state: "gone" });
      expect(starts).toEqual(["/tidy the notes"]);
    });

    it("goes ahead of what they write next, and is said to be taken", async () => {
      const a = await held();
      await a.say({ type: "chat", sessionId: CHAT, message: "and then this", clientMessageId: "c2" });
      await new Promise((r) => setTimeout(r, 60));
      expect(starts[0]).toBe("/tidy the notes");
      expect(starts.filter((s) => s.startsWith("/tidy"))).toHaveLength(1);
      expect(a.events("inject_consumed").map((e) => e?.injectId)).toContain("c1");
      forgetMessage(CHAT, ["c2"]);
    });
  });

  it("does not offer what no running turn reads: behind a turn of its own, or with none running", async () => {
    pushInject(CHAT, "i1", "i1");
    const a = await tab();
    expect(a.events("inject_queued")).toEqual([]);
    // No step runs, and nothing is ahead of it: the turn that begins reads it first.
    await a.say(sendNow("i1"));
    expect(a.events("send_now_result")).toEqual([{ type: "send_now_result", injectId: "i1", state: "interrupting" }]);
    running();
    let ended = 0;
    runs(() => { ended++; return null; });
    pushWaitingTurn(CHAT, { start: () => {}, staysBehindStop: () => true });
    pushInject(CHAT, "i2", "i2");
    await a.say({ type: "subscribe", sessionId: CHAT });
    expect(a.events("inject_queued")).toEqual([{ type: "inject_queued", injectId: "i1", canSendNow: true }]);
    // A turn of its own goes first: that is no step to name, or to end.
    await a.say(sendNow("i2"));
    expect(a.events("send_now_result").at(-1)).toEqual({ type: "send_now_result", injectId: "i2", state: "after_step" });
    expect(ended).toBe(0);
  });
});
