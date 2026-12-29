// In Handler mode a plain spoken yes answers the waiting card in the user's own
// language; anything more, or a no, goes to the turn as words.
import { afterEach, describe, expect, it } from "vitest";
import { handleInject } from "../chat-ws/inject-router.js";
import { getApprovalManager, type ApprovalOutcome } from "../approval-manager.js";
import { getTurnRegistry, releaseTurn } from "../session/turn-lock.js";
import { resetTurnSurfaces } from "./turn-surface.js";
import { drainInjects, _resetInjectQueues } from "../agent-loop/inject-queue.js";

const DRIVE = "drive-1797000000002";

afterEach(() => { resetTurnSurfaces(); _resetInjectQueues(); releaseTurn(DRIVE); getApprovalManager().denyPendingForSession(DRIVE); });

async function say(said: string): Promise<{ outcome: ApprovalOutcome; queued: string[] }> {
  getTurnRegistry().acquireTurn(DRIVE, new AbortController(), "running");
  const waiting = getApprovalManager().requestApprovalDetailed({
    toolName: "computer", toolCallId: "tc-1", sessionId: DRIVE, context: "Should I click “Buy now”?",
    args: { action: "click", control: "Buy now" }, alwaysAsk: true, asks: [{ kind: "handler-step" }], emit: () => {},
  });
  handleInject(DRIVE, said);
  return { outcome: await waiting, queued: drainInjects(DRIVE).map((i) => i.text) };
}

describe("a spoken yes in another language", () => {
  it.each(["¡Sí!", "Oui.", "Ja, bitte.", "Sim, por favor.", "Sì.", "Да.", "是的。", "はい。", "네.", "نعم.", "हाँ।"])("%s runs the waiting step and is not queued as words", async (said) => {
    const { outcome, queued } = await say(said);
    expect(outcome.approved).toBe(true);
    expect(queued).toEqual([]);
  });

  it.each(["Ja.", "Si.", "Sim.", "Да…", "はい、", "Нет.", "いいえ。", "Да, но позже", "はい、でもまだ", "大丈夫です", "네?"])("%s leaves it undone and reaches the turn as words", async (said) => {
    const { outcome, queued } = await say(said);
    expect(outcome).toMatchObject({ approved: false, reason: "superseded" });
    expect(queued).toEqual([said]);
  });
});
