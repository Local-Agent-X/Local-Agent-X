// A spoken approval is answered in the user's own language: a plain yes
// approves the call, a plain no declines it, anything else is asked again.
import { describe, expect, it } from "vitest";
import { ASK_AGAIN, approvalQuestion, classifySpokenAnswer, createSpokenApprovals } from "./voice-spoken-approval.js";

const ASK = { approvalId: "apr-1", context: "Send email to bob@example.com", toolName: "email_send" };

/** Asks once, answered with `answers` in order: what was spoken and decided. */
async function call(answers: string[]) {
  const spoken: string[] = [];
  let left = false;
  const approved = await new Promise<boolean>((decide) => {
    createSpokenApprovals({
      speak: (line) => spoken.push(line),
      awaitAnswer: async () => answers.shift() ?? null,
      turnSignal: new AbortController().signal,
      log: () => {},
      resolve: (_id, yes) => { decide(yes); return true; },
      leave: () => { left = true; decide(false); },
    }).requested(ASK);
  });
  return { spoken, approved, ...(left ? { unanswered: true } : {}) };
}

const ONCE = [approvalQuestion(ASK.context)];
const TWICE = [...ONCE, ASK_AGAIN];

describe("an approval answered in another language", () => {
  it.each(["¡Sí!", "Oui.", "Ja, bitte.", "Sim, por favor.", "Sì.", "Да.", "好的。", "はい。", "네.", "نعم.", "हाँ।"])("%s approves it", async (said) => {
    expect(await call([said])).toEqual({ spoken: ONCE, approved: true });
  });

  it.each(["No, gracias.", "Non.", "Nein.", "Não.", "Annulla.", "Нет.", "不要。", "いいえ。", "아니요.", "لا.", "नहीं।"])("%s declines it at once", async (said) => {
    expect(await call([said, "yes"])).toEqual({ spoken: ONCE, approved: false });
  });

  it.each([
    "Ja.", "Si.", "Sim.", "¿Sí?", "Да…", "はい、", "Нет...", "Sí, pero cambia el asunto", "Oui, mais attends", "Да, но позже", "Да нет", "好的，但是先改标题",
    "はい、でもまだ", "大丈夫です", "結構です", "네, 근데 잠깐만요", "نعم ولكن ليس الآن", "हाँ, लेकिन बाद में",
  ])("%s is asked again, and not approved", async (said) => {
    expect(await call([said])).toEqual({ spoken: TWICE, approved: false, unanswered: true });
  });
});

describe("a yes of one language beside English", () => {
  it.each(["ok да", "yes, oui", "sure 好的", "はい OK"])("%s is unclear", (said) => {
    expect(classifySpokenAnswer(said)).toBe("unclear");
  });

  // English keeps its own reading, a trailing mark included.
  it.each([["halt", "unclear"], ["right", "unclear"], ["hai", "unclear"], ["da", "unclear"], ["ne", "unclear"], ["stop", "no"], ["no", "no"], ["OK", "yes"], ["yes,", "yes"], ["ok…", "yes"], ["no,", "no"], ["sim", "unclear"]])("%s is %s", (said, answer) => {
    expect(classifySpokenAnswer(said)).toBe(answer);
  });
});
