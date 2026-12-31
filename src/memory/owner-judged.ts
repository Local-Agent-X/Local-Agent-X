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
 * Only a yes counts, and only when the words it rests on stand in the message and are not
 * asked there. No, cannot tell, an error, a timeout and a model that is not trusted with it
 * (classifiers/owner-now-says.ts) all leave the save as it would be without this.
 * What it still misses: a yes that is wrong though the words are there (sarcasm read as
 * earnest). Everything ended on it says so (JUDGED) and can be undone like any other.
 */
import type Database from "better-sqlite3";
import { createLogger } from "../logger.js";
import { redactKnownSecrets } from "../sanitize.js";
import type { EarlierMessage, NowSaysQuestion } from "../classifiers/owner-now-says.js";
import { isAskedIn, isQuote, quoteMatcher } from "./owner-quote.js";

const logger = createLogger("memory.owner-judged");

/** All of the user's newest message, and what stood before it. */
export interface NewestMessage { message: string; name: string; earlier?: readonly EarlierMessage[] }

type Verdict = "yes" | "no" | "unjudged";
/** What a save asked of a message, by statement; `verdicts` once a model was asked. */
interface Judging { asked: Map<string, NowSaysQuestion>; verdicts?: Map<string, Verdict> }
const judgings = new WeakMap<NewestMessage, Judging>();

/** In the reason of an end that rests on a model's reading, after the fact it names. */
export const JUDGED = " (judged from the user's message)";

/** Whether the user was judged to say `statement` in `newest`. While a save is being tried
 *  out it is only noted that this was asked. */
export function judgedToSay(newest: NewestMessage, statement: string, overOpposite: boolean): boolean {
  const judging = judgings.get(newest);
  if (!judging) return false;
  if (judging.verdicts) return judging.verdicts.get(statement) === "yes";
  judging.asked.set(statement, { statement, overOpposite: overOpposite || judging.asked.get(statement)?.overOpposite });
  return false;
}

/** Whether the words an answer rests on are in the message, said and not asked. */
const restsOn = (message: string, quote: string): boolean => isQuote(quote) && quoteMatcher([message])(quote) && !isAskedIn(message, quote);

async function verdictsOn(newest: NewestMessage, questions: NowSaysQuestion[]): Promise<Map<string, Verdict>> {
  const message = redactKnownSecrets(newest.message);
  // Loaded when needed: the providers behind it reach back into memory.
  const answers = await import("../classifiers/owner-now-says.js")
    .then(({ askWhatOwnerNowSays }) => askWhatOwnerNowSays({
      message, userName: newest.name, questions: questions.map((question) => ({ ...question, statement: redactKnownSecrets(question.statement) })),
      earlier: (newest.earlier ?? []).map(({ from, text }) => ({ from, text: redactKnownSecrets(text) })),
    }))
    .catch((e) => { logger.warn(`not judged: ${(e as Error).message}`); return null; });
  return new Map(questions.map(({ statement }, i): [string, Verdict] => {
    const given = answers?.[i];
    if (!given) return [statement, "unjudged"];
    const verdict = given.answer === "yes" && restsOn(message, given.quote) ? "yes" : "no";
    logger.info(`[owner-judged] "${statement.slice(0, 80)}": ${verdict} (answered ${given.answer}, on "${given.quote.slice(0, 80)}")`);
    return [statement, verdict];
  }));
}

/** Try a save out and have judged what it hangs on (see the top): `newest` is the message
 *  it answers (promotion-gate.ts newestMessageOf). `tryOut` must keep nothing: a read, or
 *  `undone`. At most one call for a save, however many facts or lines it holds. */
export async function askOwnerJudge(newest: NewestMessage | undefined, tryOut: () => unknown): Promise<void> {
  if (!newest || judgings.has(newest)) return;
  const judging: Judging = { asked: new Map() };
  judgings.set(newest, judging);
  // What fails here fails again in the save itself, which says so.
  try { tryOut(); } catch (e) { logger.debug(`trying a save out failed: ${(e as Error).message}`); }
  if (judging.asked.size === 0) judgings.delete(newest);
  else judging.verdicts = await verdictsOn(newest, [...judging.asked.values()]);
}

/** Run `fn` and take back all it wrote to `db`. */
export function undone(db: InstanceType<typeof Database>, fn: () => unknown): void {
  const takeBack = new Error("tried out");
  try { db.transaction(() => { fn(); throw takeBack; })(); } catch (e) { if (e !== takeBack) throw e; }
}

/** What the agent is told of a save a model was asked about, "" of any other. */
export function ownerJudgedNote(newest: NewestMessage | undefined): string {
  const verdicts = newest && judgings.get(newest)?.verdicts;
  return [...(verdicts ?? [])].map(([statement, verdict]) => (verdict === "yes"
    ? `\nThe user's newest message was judged to say "${statement}", so it counts as their newest word on it.`
    : `\nWhat the user said before stays: their newest message is not "${statement}" word for word, and ${verdict === "no"
      ? "was not judged to say it" : "whether it says it could not be judged"}. Ask the user which one stands.`)).join("");
}
