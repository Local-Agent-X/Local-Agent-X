// A yes in the user's own language keeps the rule an English one keeps
// (chat-ws/inject-spoken-yes.test.ts): from the orb it answers only the question
// that was on show, and anything but a yes dismisses the card as a reply does.
import { afterEach, describe, expect, it } from "vitest";
import { handleInject } from "../chat-ws/inject-router.js";
import { getApprovalManager } from "../approval-manager.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { DRIVE_ORB_SURFACE, noteMessageSurface, resetTurnSurfaces } from "./turn-surface.js";
import { drainInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";

const DRIVE = "drive-1797000000003";

afterEach(() => { resetTurnSurfaces(); _resetInjectQueues(); releaseTurn(DRIVE); getApprovalManager().clearSession(DRIVE); });

function card(kind: "handler-step" | "money") {
  getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
  const outcome = getApprovalManager().requestApprovalDetailed({
    toolName: "computer", toolCallId: "tc-1", sessionId: DRIVE, context: "Should I click “Buy now”?", action: "Click “Buy now”.",
    args: { action: "click", control: "Buy now" }, alwaysAsk: true, asks: [{ kind }], emit: () => {},
  });
  return { outcome, id: getApprovalManager().soleCardForSession(DRIVE)! };
}

const fromOrb = (said: string, asked?: string) => handleInject(DRIVE, said, undefined, [], undefined, undefined, asked);

describe("a spoken yes in another language", () => {
  it.each(["¡Sí!", "Oui.", "Ja, bitte.", "Да.", "はい。", "نعم."])("%s from the orb counts only for the card it was shown", async (said) => {
    noteMessageSurface(DRIVE, DRIVE_ORB_SURFACE);
    const { outcome, id } = card("money");
    fromOrb(said);
    fromOrb(said, "apr-another-card");
    expect(getApprovalManager().soleCardForSession(DRIVE)).toBe(id);
    fromOrb(said, id);
    expect((await outcome).approved).toBe(true);
    expect(drainInjects(DRIVE)).toEqual([]);
  });

  it.each(["Sim, por favor.", "Sì.", "是的。", "네.", "हाँ।"])("%s typed in the window runs the waiting step", async (said) => {
    const { outcome } = card("handler-step");
    handleInject(DRIVE, said);
    expect((await outcome).approved).toBe(true);
    expect(drainInjects(DRIVE)).toEqual([]);
  });

  it.each(["Ja.", "Да…", "Nein.", "No, gracias.", "いいえ。", "Да, но позже", "네?"])("%s leaves it undone and reaches the turn as words, whatever card it names", async (said) => {
    noteMessageSurface(DRIVE, DRIVE_ORB_SURFACE);
    const { outcome, id } = card("handler-step");
    fromOrb(said, id);
    expect(await outcome).toMatchObject({ approved: false, reason: "superseded" });
    expect(drainInjects(DRIVE).map((i) => i.text)).toEqual([said]);
  });

  it("the pieces the owner typed reach the queue beside the card the orb names", () => {
    getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
    handleInject(DRIVE, "Fix this: make it blue", undefined, [], undefined, undefined, "apr-1", ["make it blue"]);
    expect(drainInjects(DRIVE)).toMatchObject([{ text: "Fix this: make it blue", typedParts: ["make it blue"] }]);
  });
});
