import type Database from "better-sqlite3";
import { createLogger } from "../logger.js";
import { isUserReported, standsAsHigh } from "./fact-provenance-label.js";
import { contentWords, splitWords, tokenizeStrict } from "./text-utils.js";
import { namesSameSubject } from "./same-subject.js";
import { endUndone, undoneEndAt, withFactActor } from "./fact-events.js";
import { conductRuleIn } from "./conduct-rule.js";
import { inheritRefused, needsOwnersProof, settles } from "./fact-standoffs.js";
import { saysOtherLanguage } from "./rule-change.js";
import type { ProvenNow } from "./owner-proof.js";

const logger = createLogger("memory.index-facts");

/** Who is ending a fact's validity. "agent": an in-turn action on the user's
 *  words — update_fact, forget, or remember's contradiction pass. "resolver":
 *  a model's off-turn judgement in retainSmart (background extraction) or the
 *  supersede sweep. "background": a tool call no live user turn made — the
 *  nightly dream, a scheduled job, an eval — whose "user message" is a prompt
 *  the harness wrote, so it is not the user's say-so. "user": the user, in
 *  their own controls (undo, an explicit request handled in code). "repeat":
 *  the repeat sweep ending a statement an older current fact already says
 *  (fact-repeats.ts); `replacedBy` names that older fact. "conduct-rule": the
 *  sweep taking out a model-written rule for how to treat the user
 *  (conduct-rule-sweep.ts); `replacedBy`, when there is one, is the same fact
 *  without the rule. */
export type InvalidationActor = "agent" | "resolver" | "background" | "user" | "repeat" | "conduct-rule";

/** The statement a resolver judged to replace an existing fact: its origin,
 *  when it was said (its event date when known, else when it was saved), and
 *  what it says, with the names the user goes by (same-subject.ts). */
export interface ReplacingStatement {
  provenance: string | null;
  sourceFile: string;
  occurredAt: number | null;
  savedAt: number;
  content: string;
  entities: string[];
  userNames: string[];
  /** When the user is on record as having said it word for word (RetainedFact.provenAt). */
  provenAt?: number | null;
}

/** When a fact was said, as far as is known: its event date when it has one, else when it was
 *  saved. A fact that took the place of its copy because it was said again keeps that copy's
 *  event date (fact-corrections.ts replaceCopies), and was said when it was saved. On another
 *  machine the two are one row, which has the event date only. */
export function factSaidAt(db: InstanceType<typeof Database>, fact: { id?: number; occurredAt?: number | null; timestamp: number }): number {
  if (fact.occurredAt == null) return fact.timestamp;
  const again = db.prepare("SELECT 1 FROM facts WHERE invalidated_by = ? AND occurred_at = ? AND invalidation_reason LIKE 'superseded by #%: said again'").get(fact.id ?? null, fact.occurredAt);
  return again ? fact.timestamp : fact.occurredAt;
}

/** From when `fact` stands among the others: when it was said, or, where only a model read the
 *  user's message as saying it again (owner-judged.ts), just before the copy whose place it
 *  took was. A resolver may end nothing later for it: which of two of the user's own
 *  statements is the newest is judged, that the other is over is not. */
export const orderProvenAt = (db: InstanceType<typeof Database>, fact: { id?: number; occurredAt?: number | null; timestamp: number; orderProvenAt?: number | null }): number =>
  fact.orderProvenAt ?? factSaidAt(db, fact);

/** When the user last stood by a fact: said it, saved it, or undid its end. */
export const lastSaidAt = (db: InstanceType<typeof Database>, fact: { id?: number; occurredAt?: number | null; timestamp: number }): number =>
  Math.max(factSaidAt(db, fact), fact.timestamp, undoneEndAt(db, fact.id!) ?? 0);

/** The user gave this fact, or may have: its origin is not on record. */
export const mayBeTheirs = (fact: { provenance?: string | null; sourceFile?: string }): boolean => fact.provenance == null || isUserReported(fact);

type StoredFact = { id: number; content: string; provenance: string | null; sourceFile: string; occurredAt: number | null; timestamp: number; entities: string | null; provenAt: number | null };
const storedFact = (db: InstanceType<typeof Database>, id: number | undefined): StoredFact | undefined => db.prepare(
  "SELECT id, content, provenance, source_file AS sourceFile, occurred_at AS occurredAt, timestamp, entities, proven_at AS provenAt FROM facts WHERE id = ?",
).get(id ?? null) as StoredFact | undefined;

const asStatement = ({ id, content, entities, provenAt }: StoredFact) => ({ id, content, provenAt, entities: JSON.parse(entities || "[]") as string[] });

/** The proof on record for a statement of the user's: none for one saved without. */
const provenOnRecord = (statement: Pick<ReplacingStatement, "provenance" | "sourceFile" | "provenAt">): number | undefined =>
  (isUserReported(statement) ? statement.provenAt ?? undefined : undefined);

/**
 * Whether a resolver (a model's off-turn judgement) may end fact `id` in
 * favour of `replacing`. Two rules, both on code facts, never on the model's
 * verdict:
 *
 * - Never backwards: a statement older than the fact cannot replace it, so a
 *   late-extracted May note can never end an October one.
 * - Authority: what a model wrote on its own account (origin "assistant", not
 *   isUserReported) may be replaced by anything newer; what the user said —
 *   quoted, in the agent's words, or with no recorded origin — only by a newer
 *   statement that is itself the user's. Live 2026-10-09: background
 *   extraction saved "is the user's cousin", a 3B resolver judged it an UPDATE
 *   of the user's Merriweather story and ended it, and the agent called the
 *   story made up. That replacement was a model inference ending the user's
 *   words; a newer statement of the user's (a new vial replacing an old one,
 *   2026-11-04) is the user correcting themselves. An ended fact stays on its
 *   entity page as history, so a wrong call is visible, not lost. What takes the
 *   user's proof besides, whoever ends it, is ownersWordOn's.
 * - Same subject: the statement names everything the fact is filed under
 *   (same-subject.ts). Live 2026-11-05: a "semaglutide" restatement ended the
 *   user's reta dose record. Of a rule for the language of replies that is what
 *   they are in, and another language is the change.
 */
export function resolverMayEnd(db: InstanceType<typeof Database>, id: number, replacing: ReplacingStatement): boolean {
  const row = storedFact(db, id);
  if (!row) return true;
  if (factSaidAt(db, row) > (replacing.occurredAt ?? replacing.savedAt)) return false;
  if (!namesSameSubject(asStatement(row), replacing, replacing.userNames) && !saysOtherLanguage(row.content, replacing.content)) return false;
  return !mayBeTheirs(row) && row.provenance === "assistant" || isUserReported(replacing);
}

/** Whether what was proven said at `provenAt` was said no earlier than `old` last was. */
const saidSince = (db: InstanceType<typeof Database>, old: StoredFact, provenAt: number | undefined): boolean => provenAt !== undefined && lastSaidAt(db, old) <= provenAt;

/**
 * Whether a job no live user turn started may end fact `id`: only a fact a
 * model wrote on its own account. What the user said is ended by the user, in
 * a turn, or by a resolver that passes resolverMayEnd. The nightly dream's
 * prompt holds old transcripts and tells it to use `forget`, so the in-turn
 * confirmation (fact-confirmation.ts) read it as the user asking (memory
 * audit 2026-11-08, finding 4).
 */
export function backgroundMayEnd(db: InstanceType<typeof Database>, id: number): boolean {
  const row = db.prepare("SELECT provenance, source_file FROM facts WHERE id = ?")
    .get(id) as { provenance: string | null; source_file: string } | undefined;
  if (!row) return true;
  return row.provenance === "assistant" && !isUserReported({ provenance: row.provenance, sourceFile: row.source_file });
}

/**
 * Whether fact `id` may be ended as a repeat of fact `keptId`: the kept fact is
 * current, older, a different fact, says everything `id` says (repeatsFact),
 * and stands at least as high (standsAsHigh). Nothing is lost: the kept fact
 * says it, and the ended one stays as history naming it.
 */
export function repeatMayEnd(db: InstanceType<typeof Database>, id: number, keptId: number | undefined): boolean {
  if (keptId === undefined || keptId === id) return false;
  const read = db.prepare("SELECT content, provenance, source_file, timestamp, valid_to FROM facts WHERE id = ?");
  type Row = { content: string; provenance: string | null; source_file: string; timestamp: number; valid_to: number | null };
  const ended = read.get(id) as Row | undefined;
  const kept = read.get(keptId) as Row | undefined;
  if (!ended || !kept || kept.valid_to !== null || kept.timestamp > ended.timestamp) return false;
  return repeatsFact(ended.content, kept)
    && standsAsHigh({ provenance: kept.provenance, sourceFile: kept.source_file }, { provenance: ended.provenance, sourceFile: ended.source_file });
}

/**
 * Whether fact `id` may be ended for holding a rule for how to treat the user:
 * the fact holds one (conduct-rule.ts), the record does not say the user told
 * the agent this, and its replacement, if any, keeps every clause it has from
 * the fact, so only text is taken out, never changed or added.
 */
export function conductRuleMayEnd(db: InstanceType<typeof Database>, id: number, replacedBy: number | undefined): boolean {
  const read = db.prepare("SELECT content, provenance, source_file FROM facts WHERE id = ?");
  type Row = { content: string; provenance: string | null; source_file: string };
  const fact = read.get(id) as Row | undefined;
  if (!fact || conductRuleIn(fact.content) === undefined) return false;
  if (isUserReported({ provenance: fact.provenance, sourceFile: fact.source_file })) return false;
  if (replacedBy === undefined) return true;
  const replacement = read.get(replacedBy) as Row | undefined;
  return !!replacement && replacement.content.split(/(?<=[.!?;:])\s+/)
    .every((clause) => fact.content.includes(clause.trim().replace(/[.;:,]$/, "")));
}

/** How many facts are current and how many ended. Ended facts are history and
 *  never deleted by upkeep: a fact can leave the database only at the user's
 *  explicit request (memory_forget). The 30-day purge of ended facts and the
 *  365-day deletion of every fact are gone (memory audit 2026-11-08). */
export function validityStats(
  db: InstanceType<typeof Database>
): { valid: number; invalidated: number } {
  const valid = (db.prepare("SELECT COUNT(*) as n FROM facts WHERE valid_to IS NULL").get() as { n: number }).n;
  const invalidated = (db.prepare("SELECT COUNT(*) as n FROM facts WHERE valid_to IS NOT NULL").get() as { n: number }).n;
  return { valid, invalidated };
}

/** An end of a fact, as its caller asks for it. */
export interface FactEnd {
  by: InvalidationActor;
  reason?: string;
  replacedBy?: number;
  at?: Date;
  replacing?: ReplacingStatement;
  /** What shows that the user now says the replacing statement (owner-proof.ts provenNow). */
  proof?: ProvenNow;
  /** The user corrects this very fact, which runs without a proof (update_fact; owner, 2026-12-26). */
  correction?: boolean;
}

/**
 * As of when the user's own word on fact `old` lets it be ended as `end` asks, or
 * undefined where it does not. What they said is ended by nothing but:
 * - their own act on it: undo, forget (an end by the agent that names no replacement, which
 *   an approval card guards, tools/fact-confirmation.ts) or a correction of it;
 * - a statement they are proven to have made since: shown by the save at hand (`proof`),
 *   or on record as said word for word (`provenAt`). What waits for it (fact-standoffs.ts)
 *   is ended only by one that settles it: "I love Spanish music" ends no rule on greetings;
 * - another current fact that says the same, by which nothing is lost;
 * - a resolver, for a newer statement of theirs (resolverMayEnd), proven or not, where
 *   neither is a kind of statement that waits for the proof (fact-standoffs.ts). Until
 *   2026-12-31 none waited, and a sweep ended "Never greet me in Spanish" for "my son
 *   begged me, greet me in Spanish", which the save itself had refused to.
 * The conduct-rule sweep takes nothing that is on record as theirs (conductRuleMayEnd).
 */
function ownersWordOn(db: InstanceType<typeof Database>, old: StoredFact, end: FactEnd, now: number): number | undefined {
  // An act is on what is here, though a clock may put that later.
  const act = Math.max(now, lastSaidAt(db, old));
  if (end.by === "user" || end.by === "conduct-rule") return act;
  if (end.by === "repeat") return lastSaidAt(db, old);
  if (end.by === "agent" && (end.correction || end.replacedBy === undefined)) return act;
  const stored = storedFact(db, end.replacedBy);
  const by = stored ?? end.replacing;
  const provenAt = end.proof?.at ?? (by && provenOnRecord(by));
  const newer = stored ? asStatement(stored) : end.replacing;
  const waits = needsOwnersProof(db, asStatement(old), newer);
  // A copy that takes a fact's place is not saved yet when that ends (fact-corrections.ts replaceCopies).
  if (saidSince(db, old, provenAt) && (!waits || !newer || settles(db, asStatement(old), newer))) return provenAt;
  if (end.by !== "resolver" || !newer || waits) return undefined;
  return Math.max(end.replacing?.savedAt ?? 0, lastSaidAt(db, old));
}

/** Why fact `id` may not be ended as `end` asks; undefined when it may. */
export function whyKept(db: InstanceType<typeof Database>, id: number, end: FactEnd): string | undefined {
  const { by, replacedBy, replacing } = end;
  // An undo is the user's decision. A new one of theirs ("agent", in a turn) may change it.
  if (by !== "agent" && by !== "user" && endUndone(db, id, by === "conduct-rule" ? undefined : replacedBy, replacing?.savedAt)) return "the user undid an end of it";
  if (by === "resolver" && (!replacing || !resolverMayEnd(db, id, replacing))) return "a resolver may not end it";
  if (by === "repeat" && !repeatMayEnd(db, id, replacedBy)) return `it is not a repeat of #${replacedBy}`;
  if (by === "conduct-rule" && !conductRuleMayEnd(db, id, replacedBy)) return "it is not a model-written rule to take out";
  if (by === "background" && !backgroundMayEnd(db, id)) return "a background job may not end what the user said";
  const old = storedFact(db, id);
  if (old && mayBeTheirs(old) && ownersWordOn(db, old, end, Date.now()) === undefined) return "it waits for the user, who is not proven to have said what replaces it since";
  return undefined;
}

/** Every end of a fact by this machine passes here, and the rules for who may end what are
 *  checked here (whyKept), not by each caller; an end from another machine, in
 *  sync/facts-sync.ts by endedAsOf. An undo writes its own (fact-undo.ts). */
export function invalidateFact(db: InstanceType<typeof Database>, id: number, opts: FactEnd): boolean {
  const kept = whyKept(db, id, opts);
  if (kept) {
    logger.info(`[memory] fact #${id} stays, ${kept}: ${opts.reason ?? ""}`);
    return false;
  }
  // last_updated always grows: sync takes the later change, and this clock may be
  // behind the one of the machine that made the last (facts-sync.ts).
  const at = (opts.at || new Date()).getTime();
  const old = storedFact(db, id);
  const asOf = old && mayBeTheirs(old) ? ownersWordOn(db, old, opts, at) : undefined;
  // What takes its place takes over what the user is asked about it.
  const takesOver = opts.replacedBy !== undefined && (opts.correction || opts.by === "repeat" || (opts.by === "resolver" && !opts.proof));
  if (takesOver && storedFact(db, opts.replacedBy)) inheritRefused(db, opts.replacedBy!, [id]);
  return withFactActor(db, opts.by, () => db
    .prepare(
      `UPDATE facts
       SET valid_to = ?, invalidated_by = ?, invalidation_reason = ?, ended_as_of = ?, last_updated = MAX(?, last_updated + 1)
       WHERE id = ? AND valid_to IS NULL`
    )
    .run(at, opts.replacedBy ?? null, opts.reason ?? null, asOf ?? null, at, id).changes > 0, { unlessSet: true });
}

/** The reasons an act of the user's own is recorded with: forget, update_fact, undo. */
const OWN_ACT = /^(?:agent forget$|superseded by \d+: agent update_fact$|undid change #\d+ )/;
/** The replacing fact has the ended one's text. */
export const SAID_AGAIN = /^(?:superseded by #\d+(?: \(judged [^)]*\))?: said again$|repeats #\d+ )/;

/** Up to when what the user had said was weighed when this fact of theirs was ended: they
 *  may have said it again since, on another machine. Of an end from before that was
 *  recorded, or from a machine that does not know of it, what its reason shows; undefined
 *  where that shows neither an act nor a proof of theirs (facts-sync.ts judges those). */
export function endedAsOf(end: { endedAsOf?: number | null; reason: string | null; validTo: number; timestamp: number }): number | undefined {
  if (end.endedAsOf != null) return end.endedAsOf;
  if (OWN_ACT.test(end.reason ?? "")) return Math.max(end.validTo, end.timestamp);
  return SAID_AGAIN.test(end.reason ?? "") ? end.timestamp : undefined;
}

/** Words that carry the claim however short — tokenizeStrict drops both:
 *  a number ("slip 31" is not "slip 14") and a negation ("does not own" is
 *  not "owns"). Each stands apart from Latin letters: "31st" is no number,
 *  "31号" is 31. */
const NUMBER = /(?<![a-z0-9])\d+(?![a-z0-9])/g;
const NEGATION = /(?<![a-z0-9])(?:not|no|never)(?![a-z0-9])/g;

/** A run of Latin letters and digits with a point before a digit in it: "3.5",
 *  ".5", "3.15rc1", "eur3.50", "1.2.3". After another point, as in "...5", a
 *  point only separates. */
const POINTED = /(?<![a-z\p{Nd}])[a-z\p{Nd}]*(?:(?<!\.)\.\p{Nd}[a-z\p{Nd}]*)+/gu;
/** An abbreviation's point, before a number with a point of its own: "rs.3.50". */
const ABBREVIATION_POINT = /(?<=[\p{L}\p{M}])\.(?=\p{Nd}+\.\p{Nd})/gu;
/** An ASCII digit beside another script's. */
const MIXED_DIGITS = /[0-9](?![0-9])\p{Nd}|(?![0-9])\p{Nd}[0-9]/u;

const DIGIT = /\p{Nd}/u;

/** The text with every script's digits written 0-9 (٣١ and ३१ are 31).
 *  Unicode keeps each script's ten together, from its zero up, so a digit's
 *  value is its distance from the start of its run. */
function asciiDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0)!;
    let start = code;
    while (DIGIT.test(String.fromCodePoint(start - 1))) start--;
    return String((code - start) % 10);
  });
}

/** The numbers in lowercased `text`. A run with one point is one number, kept
 *  whole with whatever is glued to it: "3.5" says neither 3 nor 5, ".5" is not
 *  5, and "3.15rc1" is not 3.15. "3.5kg" is then not "3.5 kg" either: nothing
 *  here tells a unit from a suffix, and a second copy costs less than a lost
 *  fact. With more points (1.2.3, 12.05.2026) it is its parts. The full-width
 *  point is a point, and an abbreviation's only separates.
 *  A bare number with only zeros after its point also says its whole number,
 *  except with exactly three: "1.000" is one thousand to many readers. */
function numbersIn(text: string): Set<string> {
  const numbers = new Set<string>();
  const pointed = text.replaceAll("\uff0e", ".").replace(ABBREVIATION_POINT, " ");
  const rest = pointed.replace(POINTED, (run) => {
    if (run.indexOf(".") !== run.lastIndexOf(".")) return run;
    const number = MIXED_DIGITS.test(run) ? run : asciiDigits(run);
    numbers.add(number);
    const whole = /^(\d+)\.(?!0{3}$)0+$/.exec(number);
    if (whole) numbers.add(whole[1]);
    return " ";
  });
  // Both readings: beside another script's digit, an ASCII number is still one.
  for (const reading of [rest, asciiDigits(rest)]) for (const n of reading.match(NUMBER) ?? []) numbers.add(n);
  return numbers;
}

export function claimWords(text: string): { words: Set<string>; numbers: Set<string>; negations: Set<string> } {
  const words = tokenizeStrict(text);
  // The extractor names the speaker "the user"; the agent uses their name.
  words.delete("user");
  const lower = text.toLowerCase();
  return {
    words,
    numbers: numbersIn(lower),
    negations: new Set(lower.match(NEGATION) ?? []),
  };
}

/** A letter of a script other than Latin. The micro sign and its like belong to none. */
const OTHER_SCRIPT_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Common}]/u;

/** A word with a capital in it. */
const CAPITALIZED = /(?<![\p{L}\p{M}\p{N}])[\p{L}\p{M}\p{N}]*\p{Lu}[\p{L}\p{M}\p{N}]*/gu;

/** The text holds a word that shows it is English: "user", one tokenizeStrict
 *  leaves out because it knows it ("the", "his", "with"), or a longer one that
 *  contentWords does ("every", "while"). Shorter ones show nothing: "in" and "no"
 *  are words of many languages, and so is German's "will". A capital counts only
 *  on the first word: "The Office" is a title in any language.
 *  Still misread: words shared with English (Romanian "are", Spanish "has", Turkish "her", Portuguese "for", the loan word "User"); sameTextKey: Turkish capitals (I, İ). */
function hasEnglishWord(text: string): boolean {
  return [...splitWords(text).slice(0, 1), ...splitWords(text.replace(CAPITALIZED, " "))].some((w) => w === "user"
    || (w.length >= 3 && tokenizeStrict(w).size === 0) || (w.length >= 5 && contentWords(w).length === 0));
}

/** Whether two facts may be compared by their words: one of them is shown to be
 *  English, and neither has a letter of another script. */
function comparedByWords(a: string, b: string): boolean {
  return !OTHER_SCRIPT_LETTER.test(a + b) && (hasEnglishWord(a) || hasEnglishWord(b));
}

/** The marks round a word that say nothing of what it says. A question mark
 *  stays, a question is not the statement, and ";" is one in Greek; so do a sign
 *  or a point before a number (-5, .5), a mark inside a word, and the feet and
 *  inches of 6' and 6''. */
const OPENING_MARKS = /^["'«([{¿¡]+/;
const CLOSING_MARKS = new Set("»)]},.;:!…。｡！।۔،؛，；：、");
const GREEK_LETTER = /\p{Script=Greek}/u;

/** The word without the marks that close it. Walked from the end: a pattern
 *  tried at every mark takes seconds on a fact that is one long row of dots. */
function withoutClosingMarks(word: string, greek: boolean): string {
  let end = word.length;
  while (end > 0) {
    if (CLOSING_MARKS.has(word[end - 1]) && !(greek && word[end - 1] === ";")) { end--; continue; }
    let quotes = end;
    while (quotes > 0 && (word[quotes - 1] === "'" || word[quotes - 1] === '"')) quotes--;
    if (quotes === end || (quotes > 0 && /\p{N}/u.test(word[quotes - 1]))) break;
    end = quotes;
  }
  return word.slice(0, end);
}

/** The text as its words in order, without what never makes two facts of one:
 *  case, spacing, the marks round a word, "the", and the script its digits are
 *  written in. A number mixing two scripts, or glued to letters, is only
 *  itself: claimWords reads a "not" in "５not" and none in "5not". "The" is left out only of English, and with a capital only as the
 *  first word: "The Office" is a name. "A" stays: "has a few friends" is not "has
 *  few friends". A mark on its own stays. */
export function sameTextKey(text: string, english: boolean): string {
  const written = text.normalize("NFC").replaceAll("\uff0e", ".")
    .replace(/[\u2018-\u201B]/g, "'").replace(/[\u201C-\u201F]/g, '"').split(/\s+/).filter(Boolean)
    .map((word) => (MIXED_DIGITS.test(word) || /[\p{L}\p{M}]/u.test(word) ? word : asciiDigits(word)));
  const greek = GREEK_LETTER.test(text);
  return written
    .filter((word, i) => !(english && (word === "the" || (i === 0 && word === "The"))))
    .map((word) => withoutClosingMarks(word.replace(OPENING_MARKS, ""), greek) || word)
    .join(" ").toLowerCase();
}

/** Whether two texts are the same words in the same order (sameTextKey). */
function sameText(a: string, b: string): boolean {
  const english = comparedByWords(a, b);
  return sameTextKey(a, english) === sameTextKey(b, english);
}

/** Every number of `content` is in `knownContent`, it is negated exactly where
 *  that is, and at least 80% of its other words are in it. */
function saidInWords(content: string, knownContent: string): boolean {
  const said = claimWords(content);
  const known = claimWords(knownContent);
  for (const n of said.numbers) if (!known.numbers.has(n)) return false;
  if (said.negations.size !== known.negations.size) return false;
  for (const w of said.negations) if (!known.negations.has(w)) return false;
  if (said.words.size === 0) return true;
  let shared = 0;
  for (const w of said.words) if (known.words.has(w)) shared++;
  return shared / said.words.size >= 0.8;
}

/** One of these facts already says this (saidInWords): for savedFromMessage only,
 *  where both restate one message. Shared words do not show that a fact agrees:
 *  "can swim" is every word of "can't swim". Directional on purpose — a
 *  short fact the new one merely mentions ("Odalys is the user's cousin") does
 *  not say a sailboat.
 *  Only English is judged by its words: which word of another language turns a
 *  fact round ("не", "pas", "nicht") is not known here. Any other pair says the
 *  same only in the same text: a second copy costs less than a lost correction. */
export function alreadySaid(content: string, candidates: Array<{ content: string }>): boolean {
  return candidates.some((c) =>
    (comparedByWords(content, c.content) || sameText(content, c.content)) && saidInWords(content, c.content));
}

/** `content` is a copy of `known`: the same words in the same order. The one
 *  test for remember, a change the resolver may not make, and the repeat sweep
 *  (fact-repeats.ts, repeatMayEnd). Until 2026-12-29 a fact holding all of its
 *  words was enough, and a correction of "can't", "hardly" or "without" was
 *  dropped as a shorter copy of what it corrects. No list of such words is
 *  whole, so what the older fact says besides is never read as nothing: a
 *  second copy costs less than a lost correction. */
export function repeatsFact(content: string, known: { content: string }): boolean {
  return sameText(content, known.content);
}

/** What the agent saved from user message `messageId` (remember / update_fact
 *  record it, resolve-tool.ts) already says this — read together, because the
 *  agent splits one message into several facts. Unless it is English, or it and each of
 *  them compare by words, one of them alone must say it too. Background
 *  extraction of the same message then has nothing to add: its restatement was a
 *  second copy that a later correction ended only half of (2026-10-18: "User's
 *  cousin Odalys keeps her sailboat … slip 14" beside the agent's "Odalys owns a
 *  sailboat named Kestrel Nine, docked at slip 14 in Port Avila"). */
export function savedFromMessage(db: InstanceType<typeof Database>, content: string, messageId: string): boolean {
  const rows = db.prepare("SELECT content FROM facts WHERE source_message_id = ? AND valid_to IS NULL")
    .all(messageId) as Array<{ content: string }>;
  if (rows.length === 0 || !saidInWords(content, rows.map((r) => r.content).join("\n"))) return false;
  return comparedByWords(content, content)
    || rows.every((r) => comparedByWords(content, r.content))
    || alreadySaid(content, rows);
}
