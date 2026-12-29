// A spoken reply approves only when nothing in it was left unread. The yes list
// is English, so a letter of another script, an accented letter or a number is
// something the list cannot judge, and the reply is asked about again.
import fc from "fast-check";
import { describe, it, expect } from "vitest";
import { ASK_AGAIN, approvalQuestion, classifySpokenAnswer, createSpokenApprovals } from "./voice-spoken-approval.js";

const CONDITION_AFTER_A_YES: ReadonlyArray<readonly [string, string]> = [
  ["Russian", "OK, но сначала покажи текст"],
  ["Chinese", "ok 不要发送"],
  ["Arabic", "yes, لكن لا ترسلها الآن"],
  ["Hindi", "ok, लेकिन अभी मत भेजो"],
  ["Korean", "sure, 아직 보내지 마"],
  ["Japanese", "OK、でもまだ送らないで"],
  ["Greek", "yes, αλλά όχι τώρα"],
  ["Spanish, whose other letters spell a yes word", "ok, allí"],
  ["French, a word that is one accented letter", "ok, à 18"],
  ["French, with no number", "OK, allé"],
];

describe("a yes with more said in another script", () => {
  it.each(CONDITION_AFTER_A_YES)("%s: %s is unclear", (_language, text) => {
    expect(classifySpokenAnswer(text)).toBe("unclear");
  });

  it.each([
    ["one other letter", "ok я"],
    ["a fullwidth no", "ok ｎｏ"],
    ["an accent typed as its own character", "okay\u0301"],
    ["such an accent on a letter with no single accented form", "yes\u0308 do it"],
  ])("%s is unclear", (_what, text) => {
    expect(classifySpokenAnswer(text)).toBe("unclear");
  });

  it.each(["ok 5", "ok, send 5", "yes, 100%", "ok ٣", "ok ５", "ok 5️⃣"])("a number is unclear: %s", (text) => {
    expect(classifySpokenAnswer(text)).toBe("unclear");
  });
});

describe("what reads as it did before", () => {
  it.each([
    "ok 👍", "ok 👍🏽", "yes ❤️", "ok ✔️", "ok!", "ok…", "«ok»", "¡ok!", "ok。", "“Yes,” go ahead — please.",
    "yes\u00a0please", "ok\u200b", "\ufeffok", "go\u200dahead do it", "that’s fine, ok",
  ])("%j is a yes", (text) => {
    expect(classifySpokenAnswer(text)).toBe("yes");
  });

  it.each(["No, не надо", "не надо, stop", "don’t send 5", "cancel 不要", "no, así no"])("%s is a no", (text) => {
    expect(classifySpokenAnswer(text)).toBe("no");
  });

  it.each([
    "sí, claro", "d'accord", "okay très bien", "ｏｋ", "ókay", "okáy",
    "ok ne l'envoie pas", "sure, pero no lo envíes todavía", "ok, но stop", "👍", "",
  ])("%j is unclear", (text) => {
    expect(classifySpokenAnswer(text)).toBe("unclear");
  });
});

/** The classifier as it was before it stopped at letters it cannot read. */
function before(text: string): string {
  const affirmative = /\b(yes|yeah|yep|yup|sure|ok|okay|alright|absolutely|definitely|approved?|confirm(ed)?|go ahead|do it|send it|go for it|sounds good|please do|of course)\b/;
  const yesWords = new Set(["yes", "yeah", "yep", "yup", "ya", "sure", "ok", "okay", "alright", "all", "right", "absolutely",
    "definitely", "approve", "approved", "confirm", "confirmed", "go", "ahead", "do", "it", "send",
    "for", "sounds", "good", "great", "please", "of", "course", "that's", "thats", "fine", "perfect",
    "thanks", "thank", "you", "works"]);
  const negative = /\b(no|nope|nah|don'?t|do not|not|stop|cancel|wait|hold on|hold off|never|negative)\b/;
  const answerYes = /\b(yes|yeah|yep|yup|sure|ok|okay|alright|absolutely|definitely|of course)\b/;
  const lower = text.toLowerCase().replace(/[’]/g, "'");
  const words = lower.replace(/[^a-z' ]+/g, " ").split(/\s+/).filter(Boolean);
  const yes = affirmative.test(lower) && words.length <= 6 && words.every((w) => yesWords.has(w));
  const no = negative.test(lower);
  if (yes && !no) return "yes";
  if (no) return answerYes.test(lower) ? "unclear" : "no";
  return "unclear";
}

const YES_ISH = ["yes", "Yes", "yeah", "OK", "ok", "okay", "sure", "go ahead", "do it", "send it", "please", "all", "that's", "that’s", "thanks"];
const OTHER_ENGLISH = ["no", "don't", "not", "stop", "wait", "hold on", "but", "first", "show", "me", "right"];
const MARKS = [",", ".", "!", "?", "…", "«", "»", "-", "。", "\u00a0", "\u200b"];
const UNREADABLE = ["но", "сначала", "不要", "发送", "لا", "मत", "아직", "まだ", "όχι", "à", "allí", "é", "ｎｏ", "5", "18", "٣", "½"];
const EMOJI = ["👍", "❤️", "👎"];

const reply = (...pools: string[][]) =>
  fc.array(fc.tuple(fc.constantFrom(...pools.flat()), fc.constantFrom(" ", " ", "")), { maxLength: 8 })
    .map((parts) => parts.map(([word, gap]) => word + gap).join(""));

/** Lengths are kept short on the yes side so that many of the replies are yeses. */
const mostlyYes = (...pools: string[][]) =>
  fc.tuple(fc.array(fc.constantFrom(...YES_ISH), { minLength: 1, maxLength: 3 }), reply(...pools))
    .map(([yes, rest]) => `${yes.join(" ")} ${rest}`);

/** The only replies here that another language's list now answers: of the parts
 *  above and of single characters, the ones that are a whole yes or no. */
const NOW_ANSWERED: Readonly<Record<string, string>> = { "لا": "no", "不要": "no", "不": "no", "别": "no", "停": "no", "네": "yes", "예": "yes" };
const lettersOf = (text: string): string => text.replace(/[\p{P}\s\p{Cf}]/gu, "");

const RUNS = { numRuns: 3000 };

describe("against the classifier as it was", () => {
  it("a verdict only ever moves from yes to unclear, and only over a letter or number, or from unclear to the answer named above", () => {
    const pools = [YES_ISH, OTHER_ENGLISH, MARKS, UNREADABLE, EMOJI];
    fc.assert(fc.property(fc.oneof(reply(...pools), mostlyYes(MARKS, UNREADABLE, EMOJI), fc.string({ unit: "grapheme" })), (text) => {
      const was = before(text);
      const is = classifySpokenAnswer(text);
      if (was === "unclear" && is !== was) {
        expect([text, is]).toEqual([text, NOW_ANSWERED[lettersOf(text)]]);
        return;
      }
      if (is !== was) expect([was, is, /[^\P{L}a-zA-Z]|\p{N}|\p{M}/u.test(text)]).toEqual(["yes", "unclear", true]);
    }), RUNS);
  });

  it("a reply of a-z, punctuation and emoji reads the same", () => {
    fc.assert(fc.property(fc.oneof(reply(YES_ISH, OTHER_ENGLISH, MARKS, EMOJI), mostlyYes(MARKS, EMOJI, YES_ISH)), (text) => {
      expect(classifySpokenAnswer(text)).toBe(before(text));
    }), RUNS);
  });

  it("no reply holding something unreadable is a yes", () => {
    fc.assert(fc.property(mostlyYes(MARKS, EMOJI), fc.constantFrom(...UNREADABLE), mostlyYes(MARKS), (start, unread, end) => {
      expect(classifySpokenAnswer(`${start}${unread} ${end}`)).not.toBe("yes");
    }), RUNS);
  });
});

describe("the approval on a call", () => {
  const ASK = { approvalId: "apr-1", context: "Send email to bob@example.com", toolName: "email_send" };

  /** Asks once, answered with `answers` in order: what was spoken and decided. */
  async function call(answers: string[]) {
    const spoken: string[] = [];
    const approved = await new Promise<boolean | "unanswered">((decide) => {
      createSpokenApprovals({
        speak: (line) => spoken.push(line),
        awaitAnswer: async () => answers.shift() ?? null,
        turnSignal: new AbortController().signal,
        log: () => {},
        resolve: (_id, yes) => { decide(yes); return true; },
        leave: () => decide("unanswered"),
      }).requested(ASK);
    });
    return { spoken, approved };
  }

  it.each(CONDITION_AFTER_A_YES)("%s: %s does not approve it, and the user is asked again", async (_language, text) => {
    expect(await call([text])).toEqual({ spoken: [approvalQuestion(ASK.context), ASK_AGAIN], approved: "unanswered" });
  });

  it("said twice, it is still not a yes", async () => {
    const text = "OK, но сначала покажи текст";
    expect(await call([text, text])).toEqual({ spoken: [approvalQuestion(ASK.context), ASK_AGAIN], approved: "unanswered" });
  });

  it("a plain yes to the second question approves it", async () => {
    expect(await call(["OK, но сначала покажи текст", "yes"])).toEqual({ spoken: [approvalQuestion(ASK.context), ASK_AGAIN], approved: true });
  });
});
