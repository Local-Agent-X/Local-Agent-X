/**
 * The second proof that a statement is the user's own newest word, for a message that
 * says it loosely ("actually, back to tea"): a model reads the message and answers yes.
 * The first, word for word, is owner-statement.ts, and owner-proof.ts ownerNowSays
 * is the one place that reads both, so every writer of memory gets this one through it.
 *
 * The facts code that needs the answer cannot wait for a model, so a save is run twice.
 * A writer hands its save to `askOwnerJudge` first, which runs it without keeping
 * anything. Whatever that run asks and the message does not prove word for word is noted,
 * and so what is asked is by construction only what changes the outcome. If anything was,
 * it is put to the model in one call and the answers are kept with the message, where the
 * save proper finds them. A save that never comes through here is proven word for word or not at all.
 *
 * Never asked: where the turn is not the user's, or their message holds a paste, a file or
 * the page's own text, or the save quotes none of it. There is no `newest` then
 * (tool-execution/memory-promotion-request.ts newestOf, auto-extract.ts).
 *
 * An answer counts only when all of it is clear (classifiers/owner-now-says.ts) and code
 * sees the message say it too, and nothing beside it (owner-clause.ts, which says what that
 * misses). What it says of which of two things the user said last ends neither, then or
 * later (RetainedFact.orderProvenAt). Anything else, an error, a timeout and a model that is not trusted with it
 * leave the save as it would be without this. Everything ended on it says so (JUDGED) and
 * can be undone like any other.
 *
 * It counts as of the message's own time. The save proper runs after the wait and reads
 * the facts afresh; what was said after the message is not ended or outranked by it, and
 * once the user has sent another message, in any chat, it proves nothing.
 *
 * The wait is at most the classifier's 15 s. A profile, notes or brief save holds that
 * file's write queue meanwhile (profile-write-queue.ts): it has to settle the file it read.
 */
import type Database from "better-sqlite3";
import { createLogger } from "../logger.js";
import { redactKnownSecrets } from "../sanitize.js";
import type { EarlierMessage, NowSaysAnswer, NowSaysQuestion } from "../classifiers/owner-now-says.js";
import { readsAsSaid, type Wanted } from "./owner-clause.js";
import { newestMessageOf, unprovenOf, type MemoryPromotionContext } from "./promotion-gate.js";

const logger = createLogger("memory.owner-judged");

/** All of the user's newest message, and what stood before it. `chat`: where they sent it.
 *  `at`: when, or a time before that. `isNewest`: whether they have sent no other since, in any chat. */
export interface NewestMessage { message: string; name: string; earlier?: readonly EarlierMessage[]; chat?: string; at?: number; isNewest?: () => boolean }

/** What a save asks of a message. `latest`: the time of the newest thing the user said that
 *  it would end or outrank. */
export interface Hangs extends Wanted { latest?: number }
interface Ask extends Hangs { statement: string }
/** The model's answers by statement, null for one that nobody judged. */
type Answers = Map<string, NowSaysAnswer | null>;
/** What a save asked of a message; `answers` once a model was. */
interface Judging { asks: Ask[]; answers?: Answers }
const judgings = new WeakMap<NewestMessage, Judging>();

/** In the reason of an end that rests on a model's reading, after the fact it names. */
export const JUDGED = " (judged from the user's message)";

/** Whether what was said at `latest` was said no later than `newest`. */
export const saidBy = (newest: NewestMessage, latest: number | undefined): boolean => latest === undefined || (newest.at !== undefined && latest <= newest.at);

function counts(newest: NewestMessage, { asks, answers = new Map() }: Judging, { statement, latest, wholeRule, apart }: Ask): boolean {
  const answer = answers.get(statement);
  // On record against one line of a save, it is so for the others.
  const wanted = { apart, wholeRule: wholeRule || (!apart && asks.some((ask) => ask.statement === statement && ask.wholeRule)) };
  return !!answer?.clear && saidBy(newest, latest) && newest.isNewest?.() !== false
    && readsAsSaid(redactKnownSecrets(newest.message), answer.quote, statement, newest.name, wanted);
}

/** Whether the user was judged to say `statement` in `newest`. While a save is being tried
 *  out it is only noted that this was asked. */
export function judgedToSay(newest: NewestMessage, statement: string, hangs: Hangs): boolean {
  const judging = judgings.get(newest);
  if (!judging) return false;
  const ask = { statement, ...hangs };
  judging.asks.push(ask);
  return !!judging.answers && counts(newest, judging, ask);
}

async function answersOn(newest: NewestMessage, asks: readonly Ask[]): Promise<Answers> {
  const questions = [...new Set(asks.map(({ statement }) => statement))].map((statement): NowSaysQuestion =>
    ({ statement, overOpposite: asks.some((ask) => ask.statement === statement && ask.wholeRule) }));
  // Loaded when needed: the providers behind it reach back into memory.
  const answers = await import("../classifiers/owner-now-says.js")
    .then(({ askWhatOwnerNowSays }) => askWhatOwnerNowSays({
      chat: newest.chat, message: redactKnownSecrets(newest.message), userName: newest.name,
      questions: questions.map((question) => ({ ...question, statement: redactKnownSecrets(question.statement) })),
      earlier: (newest.earlier ?? []).map(({ from, text }) => ({ from, text: redactKnownSecrets(text) })),
    }))
    .catch((e) => { logger.warn(`not judged: ${(e as Error).message}`); return null; });
  return new Map(questions.map(({ statement }, i) => {
    const answer = answers?.[i] ?? null;
    logger.info(`[owner-judged] "${statement.slice(0, 80)}": ${answer ? `${answer.clear ? "clear" : "not clear"}, on "${answer.quote.slice(0, 80)}"` : "nobody judged it"}`);
    return [statement, answer];
  }));
}

/** Try a save out and have judged what it hangs on (see the top): `newest` is the message
 *  it answers (promotion-gate.ts newestMessageOf). `tryOut` must keep nothing: a read, or
 *  `undone`. At most one call for a save, however many facts or lines it holds. */
export async function askOwnerJudge(newest: NewestMessage | undefined, tryOut: () => unknown): Promise<void> {
  if (!newest || judgings.has(newest)) return;
  const judging: Judging = { asks: [] };
  judgings.set(newest, judging);
  // What fails here fails again in the save itself, which says so.
  try { tryOut(); } catch (e) { logger.debug(`trying a save out failed: ${(e as Error).message}`); }
  if (judging.asks.length === 0) judgings.delete(newest);
  // What the user said since the message stays, whatever a model reads in it.
  const open = judging.asks.filter(({ latest }) => saidBy(newest, latest));
  if (open.length > 0) judging.answers = await answersOn(newest, open);
}

/** Run `fn` and take back all it wrote to `db`. */
export function undone(db: InstanceType<typeof Database>, fn: () => unknown): void {
  const takeBack = new Error("tried out");
  try { db.transaction(() => { fn(); throw takeBack; })(); } catch (e) { if (e !== takeBack) throw e; }
}

const ASK = "Ask the user which one stands.";

const countsWhole = (newest: NewestMessage, judging: Judging, statement: string): boolean =>
  judging.asks.every((ask) => ask.statement !== statement || counts(newest, judging, ask));

function judgedLine(newest: NewestMessage, judging: Judging, statement: string): string {
  const asks = judging.asks.filter((ask) => ask.statement === statement);
  const counted = asks.filter((ask) => counts(newest, judging, ask)).length;
  if (countsWhole(newest, judging, statement)) return `\nThe user's newest message was judged to say "${statement}", so it counts as their newest word on it.`;
  if (asks.some(({ latest }) => !saidBy(newest, latest))) return `\nWhat the user said stays: it came after the message this save of "${statement}" answers, or is not for it to replace. ${ASK}`;
  return `\nWhat the user said before stays: their newest message is not "${statement}" word for word, and ${counted > 0
    ? "was judged to go back to it, which does not say that the rest is over" : judging.answers?.get(statement)
      ? "was not judged to say it" : "whether it says it could not be judged"}. ${ASK}`;
}

/** What the agent is told of what else the user said that a correction denies. */
export const alsoSaidNote = (stays: readonly { id?: number; content: string }[] = []): string =>
  stays.map(({ id, content }) => `\nThe user also said "${content}" (#${id}). That contradicts this, and stays. ${ASK}`).join("");

/** What the agent is told of a save that hung on the user saying something: that a model
 *  read it so, or that it was not proven and they are to be asked. "" of any other.
 *  `outcome` "replaced": the save took the place of the fact it names, proven or not
 *  (update_fact), so that what they said before stays would be untrue. */
export function ownerJudgedNote(context: MemoryPromotionContext | undefined, outcome?: "replaced"): string {
  const newest = newestMessageOf(context);
  const judging = newest && judgings.get(newest);
  const judged = new Set(judging?.asks.map(({ statement }) => statement));
  if (outcome === "replaced") return [...judged].filter((statement) => countsWhole(newest!, judging!, statement)).map((statement) => judgedLine(newest!, judging!, statement)).join("");
  const unproven = [...unprovenOf(context)].filter((statement) => !judged.has(statement));
  return [
    ...[...judged].map((statement) => judgedLine(newest!, judging!, statement)),
    ...unproven.map((statement) => `\nWhat the user said before stays: the save does not quote a newest message of theirs that is "${statement}" and nothing else. ${ASK}`),
  ].join("");
}

type Shown = { id?: number; content: string };
type Saved = { fact?: Shown; stays?: ReadonlyArray<Shown & { mayHold?: boolean }>; ended?: readonly Shown[] };

const changedNote = ({ id, content }: Shown): string =>
  `\nThe user also said "${content}" (#${id}). This is the same but for one word, so it may take its place or be one more rule. Both stay, also when either is said again. ${ASK} If only one does, \`forget\` the other.`;

/** `note` with what a save did to the other statements it met: which it took the place of,
 *  and the question for each that stands beside it though the user said it, where the note
 *  does not ask about that fact yet. No tool save leaves two such without a word. */
export const withOutcome = (note: string, saved: readonly Saved[]): string => note
  + saved.flatMap(({ fact, ended = [] }) => ended.map(({ id, content }) => `\n"${fact?.content}" replaces "${content}" (#${id}), which is history now.`)).join("")
  + saved.map(({ fact, stays = [] }) => {
    const isAsked = note.split("\n").some((line) => line.includes(`"${fact?.content}"`) && line.includes(ASK));
    return stays.filter(({ mayHold }) => mayHold).map(changedNote).join("") + (isAsked ? "" : alsoSaidNote(stays.filter(({ mayHold }) => !mayHold)));
  }).join("");
