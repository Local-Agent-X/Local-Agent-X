// Handler mode (drive-mode/confirm.ts): a plain spoken "yes" while one card
// waits answers it, and is not sent to the turn as words. Anything else said,
// or a yes in an ordinary chat, goes the usual way: the reply dismisses the card.
import { afterEach, describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { handleInject } from "./inject-router.js";
import { attachMessageRouter } from "./message-router.js";
import { isInHand } from "./received-messages.js";
import { getApprovalManager, type ApprovalOutcome } from "../approval-manager.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { DRIVE_ORB_SURFACE, noteMessageSurface, resetTurnSurfaces } from "../drive-mode/turn-surface.js";
import { drainInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";

const DRIVE = "drive-1797000000000";
const CHAT = "chat-spoken-yes";

afterEach(() => { resetTurnSurfaces(); _resetInjectQueues(); releaseTurn(DRIVE); releaseTurn(CHAT); getApprovalManager().denyPendingForSession(DRIVE); getApprovalManager().denyPendingForSession(CHAT); });

function card(sessionId: string, toolCallId = "tc-1"): Promise<ApprovalOutcome> {
  return getApprovalManager().requestApprovalDetailed({
    toolName: "computer", toolCallId, sessionId, context: "Should I click “Send”?",
    args: { action: "click", control: "Send", n: toolCallId }, alwaysAsk: true, asks: [{ kind: "tool-card" }], emit: () => {},
  });
}

describe("a spoken yes in Handler mode", () => {
  it("approves the one waiting card and is not queued as words", async () => {
    getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
    const waiting = card(DRIVE);
    handleInject(DRIVE, "Yes.");
    expect((await waiting).approved).toBe(true);
    expect(drainInjects(DRIVE)).toEqual([]);
  });

  it("sent twice under one id, answers no second card", async () => {
    getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
    let receive!: (data: Buffer) => unknown;
    const ws = { readyState: 1, send: () => {}, on: (event: string, cb: typeof receive) => { if (event === "message") receive = cb; } } as unknown as WebSocket;
    attachMessageRouter({ ws, subscriptions: new Set<string>() });
    const yes = () => receive(Buffer.from(JSON.stringify({ type: "inject", sessionId: DRIVE, message: "yes", injectId: "yes-1" })));
    const first = card(DRIVE);
    await yes();
    expect((await first).approved).toBe(true);
    expect(isInHand(DRIVE, ["yes-1"])).toBe(false);
    let answered = false;
    void card(DRIVE, "tc-2").then(() => { answered = true; });
    await yes();
    await new Promise((r) => setTimeout(r, 0));
    expect(answered).toBe(false);
    expect(drainInjects(DRIVE)).toEqual([]);
  });

  describe("a question with a reason only a person shown it can answer", () => {
    const ask = (over: Record<string, unknown> = {}) => {
      const outcome = getApprovalManager().requestApprovalDetailed({
        toolName: "computer", toolCallId: "tc-1", sessionId: DRIVE, context: "Press Pay on example.com.", action: "Press Pay on example.com.",
        args: { action: "click", ...over }, asks: [{ kind: "money" }], emit: () => {}, ...over,
      });
      let settled = false;
      void outcome.then(() => { settled = true; });
      return { outcome, id: () => getApprovalManager().soleCardForSession(DRIVE)!, settled: () => settled };
    };

    it("is answered from the orb only when the orb had all of it in view", async () => {
      getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
      noteMessageSurface(DRIVE, DRIVE_ORB_SURFACE);
      const card = ask();
      const inject = (askedOnOrb?: string) => handleInject(DRIVE, "yes", undefined, [], undefined, undefined, askedOnOrb);
      inject();
      inject("apr-some-other-card");
      await Promise.resolve();
      // The card goes on waiting in the app, and the yes is not sent on as words.
      expect(card.settled()).toBe(false);
      expect(drainInjects(DRIVE)).toEqual([]);
      inject(card.id());
      expect((await card.outcome).approved).toBe(true);
    });

    it("carries the orb's word for it on its own frame", async () => {
      getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
      const card = ask();
      let receive: ((data: Buffer) => unknown) | undefined;
      const ws = { readyState: 1, send: () => {}, on: (event: string, cb: (data: Buffer) => unknown) => { if (event === "message") receive = cb; } } as unknown as WebSocket;
      attachMessageRouter({ ws, subscriptions: new Set<string>() });
      await receive!(Buffer.from(JSON.stringify({ type: "inject", sessionId: DRIVE, message: "yes", surface: DRIVE_ORB_SURFACE, asked: card.id() })));
      expect((await card.outcome).approved).toBe(true);
    });

    it("typed in Agent X's window, the yes is to the card there", async () => {
      getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
      noteMessageSurface(DRIVE, "app");
      const card = ask();
      handleInject(DRIVE, "yes");
      expect((await card.outcome).approved).toBe(true);
    });
  });

  it("anything more than yes dismisses the card and reaches the turn", async () => {
    getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
    const waiting = card(DRIVE);
    handleInject(DRIVE, "yes but change the subject first");
    expect(await waiting).toMatchObject({ approved: false, reason: "superseded" });
    expect(drainInjects(DRIVE).map((i) => i.text)).toEqual(["yes but change the subject first"]);
  });

  it("does not guess between two waiting cards", async () => {
    getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
    const first = card(DRIVE, "tc-1");
    const second = card(DRIVE, "tc-2");
    handleInject(DRIVE, "yes");
    expect((await first).approved).toBe(false);
    expect((await second).approved).toBe(false);
  });

  it("answers a card in an ordinary chat Handler mode is continuing", async () => {
    getTurnRegistry().acquireTurn(CHAT, new AbortController(), "running");
    const waiting = card(CHAT);
    noteMessageSurface(CHAT, DRIVE_ORB_SURFACE);
    const yes = (asked?: string) => handleInject(CHAT, "yes", undefined, [], undefined, undefined, asked);
    const id = getApprovalManager().soleCardForSession(CHAT)!;
    // Begun before this question came up: the card goes on waiting.
    yes();
    yes("apr-the-one-before");
    expect(getApprovalManager().soleCardForSession(CHAT)).toBe(id);
    yes(id);
    expect((await waiting).approved).toBe(true);
    expect(drainInjects(CHAT)).toEqual([]);
  });

  it("a yes typed in an ordinary chat is a reply, as before", async () => {
    getTurnRegistry().acquireTurn(CHAT, new AbortController(), "running");
    const waiting = card(CHAT);
    handleInject(CHAT, "yes");
    expect((await waiting).approved).toBe(false);
    expect(drainInjects(CHAT).map((i) => i.text)).toEqual(["yes"]);
  });
});
