// Handler mode (drive-mode/confirm.ts): a plain spoken "yes" while one card
// waits answers it, and is not sent to the turn as words. Anything else said,
// or a yes in an ordinary chat, goes the usual way: the reply dismisses the card.
import { afterEach, describe, expect, it } from "vitest";
import { handleInject } from "./inject-router.js";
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
    handleInject(CHAT, "yes");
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
