/**
 * Spoken approvals: when a tool on a call needs the user's OK, LAX asks out
 * loud and the user's next words answer it, the way a click answers the card
 * in a typed chat.
 *
 * The question is built from the call's own approval line (the same text the
 * card shows, buildApprovalContext), never from the model's words, so a "yes"
 * approves what will actually run. A question with a reason only a person shown
 * it can answer (planted text, money, a secret going out) says each reason and
 * the whole action, and is not taken by voice when that is too long to say
 * (tool-execution/card-words.ts): the user is told to answer in the app, and
 * the card waits there for a while, no longer than the turn; what is said
 * meanwhile is not an answer, unless it is plainly a refusal. The answer is read
 * strictly: only a short, plainly affirmative reply approves; anything with a no
 * in it declines; an unclear reply is asked once more. Without a yes or a no the
 * call does not run either, and is recorded as unanswered, never as the user's no.
 *
 * Before this, every approval on a call was declined unasked (2026-11-09): a
 * spoken turn could not send, buy, or run anything that needed an OK.
 */
import { getApprovalManager } from "../approval-manager.js";
import { listedAnswer, listedRefusal } from "../drive-mode/spoken-answers.js";

export type SpokenAnswer = "yes" | "no" | "unclear";

/** How long the user has to answer before the turn goes on without one. */
export const ANSWER_WINDOW_MS = 45_000;

const MAX_YES_WORDS = 6;
const MAX_CONTEXT_CHARS = 160;

/** A reply approves only when it holds one of these... */
const AFFIRMATIVE = /\b(yes|yeah|yep|yup|sure|ok|okay|alright|absolutely|definitely|approved?|confirm(ed)?|go ahead|do it|send it|go for it|sounds good|please do|of course)\b/;
/** ...and every word in it is one of these (so "yes, but change it" is not a yes). */
const YES_WORDS = new Set([
  "yes", "yeah", "yep", "yup", "ya", "sure", "ok", "okay", "alright", "all", "right", "absolutely",
  "definitely", "approve", "approved", "confirm", "confirmed", "go", "ahead", "do", "it", "send",
  "for", "sounds", "good", "great", "please", "of", "course", "that's", "thats", "fine", "perfect",
  "thanks", "thank", "you", "works",
]);
/** What YES_WORDS cannot judge: a letter outside a-z (an accented one too, also
 *  when the accent is its own character) or a digit, in any script. A reply
 *  holding one is not a yes: "OK, но сначала покажи текст" sets a condition. */
const UNREAD = /[^\P{L}a-z]|[a-z]\p{M}|\p{N}/u;
const NEGATIVE = /\b(no|nope|nah|don'?t|do not|not|stop|cancel|wait|hold on|hold off|never|negative)\b/;
/** A yes said as an answer, as opposed to an action named ("don't send it"):
 *  next to a no, it makes the reply unclear. */
const ANSWER_YES = /\b(yes|yeah|yep|yup|sure|ok|okay|alright|absolutely|definitely|of course)\b/;

/** A refusal said on its own, with nothing else in it: "no", "never mind",
 *  "don't send it". For words heard while a card waits in the app, where a no
 *  inside a longer sentence ("no idea where my keys are") is about something else.
 *  English only: the other languages are listedRefusal (spoken-answers.ts). */
const REFUSAL_WORDS = new Set([
  "no", "nope", "nah", "don't", "dont", "do", "not", "stop", "cancel", "never", "mind", "forget", "leave", "skip",
  "it", "that", "this", "send", "thanks", "thank", "you", "please", "just", "now", "ok", "okay",
]);
const REFUSAL = /\b(no|nope|nah|don'?t|do not|not now|stop|cancel|never mind|forget it|leave it|skip it)\b/;

export function isPlainRefusal(text: string): boolean {
  const lower = text.toLowerCase().replace(/[’]/g, "'");
  const words = lower.replace(/[^a-z' ]+/g, " ").split(/\s+/).filter(Boolean);
  return REFUSAL.test(lower) && !UNREAD.test(lower) && words.length <= MAX_YES_WORDS && words.every((w) => REFUSAL_WORDS.has(w));
}

/** Read the user's spoken reply to an approval question. */
/** Read the user's spoken reply to an approval question: as English, and where
 *  that says nothing, as a yes or no of another language (spoken-answers.ts). */
export function classifySpokenAnswer(text: string): SpokenAnswer {
  const english = classifyEnglish(text);
  return english === "unclear" ? listedAnswer(text) ?? "unclear" : english;
}

function classifyEnglish(text: string): SpokenAnswer {
  const lower = text.toLowerCase().replace(/[’]/g, "'");
  const words = lower.replace(/[^a-z' ]+/g, " ").split(/\s+/).filter(Boolean);
  const yes = AFFIRMATIVE.test(lower) && !UNREAD.test(lower) && words.length <= MAX_YES_WORDS && words.every((w) => YES_WORDS.has(w));
  const no = NEGATIVE.test(lower);
  if (yes && !no) return "yes";
  if (no) return ANSWER_YES.test(lower) ? "unclear" : "no";
  return "unclear";
}

/** The question spoken for an approval, from the call's approval line. */
export function approvalQuestion(context: string): string {
  const line = context.replace(/\s+/g, " ").trim().replace(/[.:;,\s]+$/, "");
  const said = line.length > MAX_CONTEXT_CHARS ? `${line.slice(0, MAX_CONTEXT_CHARS).trimEnd()}…` : line;
  return ` That needs your OK: ${said}. Should I go ahead?`;
}

/** Said when the question is too long to put into words: the card has it. */
export const ANSWER_IN_APP = " That needs your OK, and there is too much to it to read out. Please answer it in the app. I'll wait two minutes, or say never mind.";

/** How long the turn waits for an answer in the app before it goes on without
 *  one: opening the app takes longer than saying yes. */
export const IN_APP_WINDOW_MS = 120_000;

/** Said to a yes, or the first other words, heard while the card waits. */
export const STILL_IN_APP = " I'm still waiting for your answer in the app. Say never mind to drop it.";

/** Said when nobody answered in the app, so the wait never just ends. */
export const LEFT_UNDONE = " I didn't get an answer in the app, so I left that undone.";

export const ASK_AGAIN = " Sorry, should I go ahead? Yes or no.";

export interface SpokenApprovalDeps {
  /** Speak a line on the call (it also enters the turn's stored text). */
  speak: (line: string) => void;
  /** The user's next words; "" for words that began before the question had
   *  been said in full, which answer nothing; or null when the window closes, the turn ends, or
   *  `cancel` fires. Absent where the session has nobody to answer (dictate). */
  awaitAnswer?: (timeoutMs: number, cancel: AbortSignal) => Promise<string | null>;
  /** Ends the turn's asks (a barge-in, a typed message replacing the turn). */
  turnSignal: AbortSignal;
  log: (line: string) => void;
  /** `shown`: what was said out loud, which is what a yes answers. */
  resolve?: (approvalId: string, approved: boolean, shown: string) => boolean;
  /** Settles an ask that got neither a yes nor a no. */
  leave?: (approvalId: string) => void;
}

/** The asks of one spoken turn: raise one per approval_requested, one at a
 *  time, since the user's next words can only answer the last thing asked; and
 *  stop waiting on one that was settled elsewhere (its card answered, or timed
 *  out). */
export function createSpokenApprovals(deps: SpokenApprovalDeps) {
  const resolve = deps.resolve ?? ((id, approved, shown) => getApprovalManager().resolveApproval(id, approved, false, shown));
  const leave = deps.leave ?? ((id) => getApprovalManager().leaveUnanswered(id));
  const waiting = new Map<string, AbortController>();
  let asked: Promise<void> = Promise.resolve();

  /** Wait for the card to be answered in the app. True when the user refused
   *  out loud meanwhile. */
  async function refusedWhileInApp(awaitAnswer: NonNullable<SpokenApprovalDeps["awaitAnswer"]>, cancel: AbortSignal): Promise<boolean> {
    const until = Date.now() + IN_APP_WINDOW_MS;
    let told = false;
    while (!cancel.aborted && Date.now() < until) {
      const words = await awaitAnswer(until - Date.now(), cancel);
      if (words === null || cancel.aborted) return false;
      if (isPlainRefusal(words) || listedRefusal(words)) return true;
      if (words === "" || (told && classifySpokenAnswer(words) !== "yes")) continue;
      told = true;
      deps.speak(STILL_IN_APP);
    }
    return false;
  }

  async function ask(approvalId: string, context: string, toolName: string, spoken: string | undefined, cancel: AbortController): Promise<void> {
    // Settled while another question was being asked.
    if (cancel.signal.aborted) return;
    if (!deps.awaitAnswer || deps.turnSignal.aborted) {
      waiting.delete(approvalId);
      leave(approvalId);
      return;
    }
    const onTurnEnd = () => cancel.abort();
    deps.turnSignal.addEventListener("abort", onTurnEnd, { once: true });
    try {
      if (spoken === "") {
        deps.speak(ANSWER_IN_APP);
        deps.log(`[voice-ws] ${toolName} waits on its card: too long to ask out loud`);
        if (await refusedWhileInApp(deps.awaitAnswer, cancel.signal)) {
          resolve(approvalId, false, ANSWER_IN_APP);
          return;
        }
        // Answered in the app: a no-op here. The turn ended, or nobody came:
        // unanswered, so no card outlives the turn that asked.
        if (!cancel.signal.aborted) deps.speak(LEFT_UNDONE);
        leave(approvalId);
        return;
      }
      const question = spoken ? ` That needs your OK: ${spoken} Should I go ahead?` : approvalQuestion(context);
      deps.speak(question);
      let heard = await deps.awaitAnswer(ANSWER_WINDOW_MS, cancel.signal);
      // Once more after an unclear reply, and once more again for someone who
      // spoke over the question.
      for (let again = 0; again < (heard === "" ? 2 : 1) && classifyOrNull(heard) === "unclear"; again++) {
        deps.speak(ASK_AGAIN);
        heard = await deps.awaitAnswer(ANSWER_WINDOW_MS, cancel.signal);
      }
      const answer = classifyOrNull(heard);
      // Settled elsewhere: both are a no-op on a settled ask. Turn ended (a
      // typed message, the call hung up), silence or no clear answer: nobody
      // said yes, and nobody said no.
      deps.log(`[voice-ws] spoken approval for ${toolName}: ${cancel.signal.aborted ? "ended unanswered" : answer ?? "no answer"}`);
      if (!cancel.signal.aborted && (answer === "yes" || answer === "no")) resolve(approvalId, answer === "yes", question);
      else leave(approvalId);
    } finally {
      waiting.delete(approvalId);
      deps.turnSignal.removeEventListener("abort", onTurnEnd);
    }
  }

  return {
    requested(event: { approvalId: string; context: string; toolName: string; spoken?: string }): void {
      const cancel = new AbortController();
      waiting.set(event.approvalId, cancel);
      asked = asked.then(() => ask(event.approvalId, event.context, event.toolName, event.spoken, cancel));
    },
    settled(approvalId: string): void {
      waiting.get(approvalId)?.abort();
      waiting.delete(approvalId);
    },
  };
}

function classifyOrNull(text: string | null): SpokenAnswer | null {
  return text === null ? null : classifySpokenAnswer(text);
}
