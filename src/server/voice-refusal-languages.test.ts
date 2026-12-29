// A card too long to read out waits in the app while the call goes on. A plain
// refusal in any of the user's languages ends it, as an English one does; a yes,
// a "wait" or other talk leaves it waiting. Through the real approval manager.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getApprovalManager } from "../approval-manager.js";
import type { ServerEvent } from "../types.js";
import { listedAnswer, listedRefusal, SPOKEN_ANSWERS } from "../drive-mode/spoken-answers.js";
import { ANSWER_IN_APP, ASK_AGAIN, IN_APP_WINDOW_MS, STILL_IN_APP, approvalQuestion, createSpokenApprovals } from "./voice-spoken-approval.js";

const CHAT = "voice-refusal-languages";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { getApprovalManager().clearSession(CHAT); vi.useRealTimers(); });

/** A payment with too much to it to be said, and what `said`, heard a second
 *  apart on the call, does to its card. */
async function callWith(...said: string[]) {
  const spoken: string[] = [];
  const approvals = createSpokenApprovals({
    speak: (line) => spoken.push(line),
    awaitAnswer: (ms, cancel) => new Promise((answer) => {
      const words = said.shift();
      setTimeout(() => answer(words ?? null), words === undefined ? ms : 1_000);
      cancel.addEventListener("abort", () => answer(null), { once: true });
    }),
    turnSignal: new AbortController().signal,
    log: () => {},
  });
  const cards: Array<Extract<ServerEvent, { type: "approval_requested" }>> = [];
  const outcome = getApprovalManager().requestApprovalDetailed({
    toolName: "http_request", toolCallId: "tc-1", sessionId: CHAT, context: "Pay the invoice.", action: `Pay ${"a long list of items, ".repeat(30)}`,
    args: { url: "https://pay.example" }, asks: [{ kind: "money" }],
    emit: (e) => {
      if (e.type === "approval_requested") { cards.push(e); approvals.requested(e); }
      if (e.type === "approval_resolved" || e.type === "approval_timeout") approvals.settled(e.approvalId);
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(cards.map((card) => card.spoken)).toEqual([""]);
  return { spoken, outcome, waiting: () => getApprovalManager().pendingCard(cards[0].approvalId) !== undefined };
}

describe("a refusal while a card waits in the app", () => {
  it.each(["Nein.", "Nein, danke.", "No, gracias.", "Non merci.", "Não.", "No, grazie.", "Нет.", "不要。", "いいえ。", "아니요.", "لا.", "नहीं।", "Never mind."])("%s ends it as the user's no", async (said) => {
    const call = await callWith(said);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await call.outcome).toMatchObject({ approved: false, reason: "declined" });
    expect(call.spoken).toEqual([ANSWER_IN_APP]);
  });

  it.each(["Ja, bitte.", "Sí.", "Да.", "Warte.", "Espera.", "待って。", "Noch nicht.", "Nein?", "Nein, das war mein Bruder", "No, gracias a Dios llegó"])("%s leaves it waiting", async (said) => {
    const call = await callWith(said);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(call.waiting()).toBe(true);
    expect(call.spoken).toEqual([ANSWER_IN_APP, STILL_IN_APP]);
    await vi.advanceTimersByTimeAsync(IN_APP_WINDOW_MS);
    expect(await call.outcome).toMatchObject({ approved: false, reason: "timeout" });
  });
});

describe("a question said out loud", () => {
  it.each(["Ja.", "Да…", "Нет...", "Oui, mais attends", "大丈夫です", "네, 근데 잠깐만요"])("%s is asked again, and with nothing clearer is left unanswered, not taken for a no", async (said) => {
    const spoken: string[] = [], settled: string[] = [];
    const answers = [said];
    createSpokenApprovals({
      speak: (line) => spoken.push(line), awaitAnswer: async () => answers.shift() ?? null, turnSignal: new AbortController().signal, log: () => {},
      resolve: (_id, yes) => { settled.push(yes ? "yes" : "no"); return true; }, leave: () => { settled.push("unanswered"); },
    }).requested({ approvalId: "apr-1", context: "Send email to bob@example.com", toolName: "email_send" });
    await vi.advanceTimersByTimeAsync(0);
    expect(spoken).toEqual([approvalQuestion("Send email to bob@example.com"), ASK_AGAIN]);
    expect(settled).toEqual(["unanswered"]);
  });
});

describe("listedRefusal", () => {
  const all = (kind: "yes" | "no" | "stop") => Object.values(SPOKEN_ANSWERS).flatMap((l) => l[kind]);

  it("is no list of its own: every refusal is a listed no, and every stop word refuses", () => {
    expect(all("yes").filter(listedRefusal)).toEqual([]);
    expect(all("stop").filter((said) => !listedRefusal(said))).toEqual([]);
  });

  it("leaves out only these, which say wait or not yet", () => {
    const left = all("no").filter((said) => !listedRefusal(said));
    expect(left.every((said) => listedAnswer(said) === "no")).toBe(true);
    expect([...new Set(left)].sort()).toEqual([
      "espera", "pas encore", "attends", "attendez", "noch nicht", "warte", "ainda não", "aspetta", "non ancora", "подожди", "подождите",
      "等一下", "待って", "待ってください", "잠깐만", "잠깐만요", "انتظر", "अभी नहीं",
    ].sort());
  });
});
