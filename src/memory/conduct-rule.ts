/**
 * A rule for how the assistant should treat the user, found inside text bound
 * for memory. Memory records the user (what they said, did, decided, prefer);
 * a rule about advising them is the assistant's stance, and once stored it is
 * recalled as part of who they are and obeyed by every later chat.
 *
 * 2026-05-14: a consolidation pass closed the user's own vial notes with "Keep
 * medical safety framing: do not prescribe dose; only sanity-check math and
 * encourage clinician/protocol guidance", and a saved fact ended "Do not
 * prescribe dosing". Months of chats read them as standing guidance about the
 * user and refused to help with their own routine.
 *
 * Shape, not topic: a clause that opens as an imperative AND is about advising
 * (prescribing, dosing, warnings, referring to a doctor or clinician).
 * "Peter never takes reta on Sundays" is a fact and passes; "Always mix with
 * 2 mL" names no advising and passes. The write gate (write-safely.ts) lets one
 * through when its own wording is in what the user typed (typedRulesIn), and skips
 * stores that hold the assistant's own rules on purpose (assistantRules).
 */

import { sameWords } from "./owner-quote.js";
import { withoutOpening } from "./owner-statement.js";

const IMPERATIVE = /^(?:do not|don['\u2019]?t|never|always|keep|only|avoid|make sure|be sure to|remember to|encourage|remind|recommend|advise|refer|defer|warn|caution|redirect|stick to|limit)\b/i;

/** An order's opening, and the word after it. With "keep", "avoid" and their like, which are
 *  the verb themselves, that is what they are about. */
const ORDER = /^(do not|don['\u2019]?t|never|always|only|make sure to|be sure to|remember to|\p{L}+)\s+(\p{L}+)(.*)$/isu;
const TAKES_A_VERB = /^(?:do|don|never|always|only|make|be|remember)\b|^dont$/i;
/** No order to do something: a verb in another form ("Never been to Paris"), one that says how
 *  somebody is ("Don't own a car"), or no verb. An unknown word is taken for a verb. */
const NO_ACT = new Set(("been had went gone was were is am are did done got gotten met saw seen knew known took taken made ate eaten drank drunk drove driven "
  + "slept thought bought brought taught found lost left won held told said gave given came felt heard kept wore worn broke broken "
  + "own have like want need know love hate believe understand a an the in on at to for of with one two three me my mine you your i").split(" "));
const REGULAR_FORM = /(?:[^su]s|[^e]ed|ing)$/;
/** "Never let me go is a novel", "Do not disturb mode is on": what is told, not ordered,
 *  unless the "is" is of a clause beside it ("when Ana is on the call"). */
const DESCRIBES = /^(?:(?!\b(?:when|while|if|unless|until|that|because|since|whether|who|what|where|how|before|after|as)\b).)*\b(?:is|was|are|were)\s+(?:an?|the|my|one|on|off)\b/isu;

/** What an agent does in a chat. A rule that names nobody is one only of these: "Don't smoke"
 *  and "Always take the bus", word for word too, are what the user says of themselves. */
const IN_CHAT = "reply|respond|answer|greet|address|write|use|say|mention|include|explain|suggest|summari[sz]e|translate|format|discuss|quote|cite|ask|apologi[sz]e|swear|be(?! (?:at|in|on|to|by|home|there|a|an|the) )";
/** Such a rule: after an opening, or by itself, where fewer verbs can be no answer or errand
 *  of the user's. "Keep" is one of an answer's shape only: "Keep kosher at home". */
const CHAT_ORDER = new RegExp(String.raw`^(?:(?:do not|don['\u2019]?t|never|always|only|make sure to|be sure to|remember to) (?:${IN_CHAT})|reply|respond|answer|greet|address|use|be(?! (?:at|in|on|to|by|home|there|a|an|the) )`
  + String.raw`|avoid|stick to|limit|keep (?:the |all )?(?:answers|replies|responses|messages|explanations|summaries|it|things)) (?!(?:of|is) )\p{L}`, "iu");

// Advising the user personally. Broad words ("safety", "medical", "framing",
// "recommend", "dose") are left out: "Keep FDA-compliant framing in store ads"
// and "do not make high-dose melatonin the default" are business notes, not a
// stance on the user (both sat in this user's memory, 2026-12-07).
const ADVISING = /\b(?:prescrib\w*|advice|clinician\w*|doctor\w*|physician\w*|warn\w*|disclaim\w*|caution\w*|pharmacist\w*|consult\w*|sanity-check\w*)\b/i;

/** Clauses split at sentence ends, semicolons and line breaks; list markers are ignored. */
const clausesOf = (text: string): string[] => text.split(/(?<=[.!?;:])\s+|\n+/).map((raw) => raw.replace(/^[\s\-*•>]+/, "").trim());

/** Every clause of `text` that is a rule for how to treat the user. */
function conductRulesIn(text: string): string[] {
  return clausesOf(text)
    .filter((clause) => IMPERATIVE.test(clause) && ADVISING.test(clause));
}

/** The first clause of `text` that is a rule for how to treat the user, or
 *  undefined when there is none. */
export function conductRuleIn(text: string): string | undefined {
  return conductRulesIn(text)[0];
}

/** Whether a clause orders the assistant to treat the user some way: an opening, a verb, and
 *  the user as whom it is done to or for ("me", "the user", one of their `names`), or "you".
 *  "My" shows less, as in "Always late for my meetings": it counts after "don't", or right
 *  after the verb. */
function ordersAssistant(clause: string, names: () => readonly string[]): boolean {
  if (!IMPERATIVE.test(clause)) return false;
  const [, opening, next, rest] = ORDER.exec(clause) ?? [];
  if (next === undefined || !/^\p{Ll}/u.test(next) || DESCRIBES.test(clause)) return false;
  const verb = TAKES_A_VERB.test(opening);
  if (verb && (NO_ACT.has(next.toLowerCase()) || REGULAR_FORM.test(next))) return false;
  const about = verb ? rest : ` ${next}${rest}`;
  if (/(?<!\p{L})(?:me|you|your|yours|the user)(?!\p{L})/iu.test(about)) return true;
  if (verb && (/^do/i.test(opening) ? /(?<!\p{L})(?:my|mine)(?!\p{L})/iu : /^\s+my\s/i).test(about)) return true;
  const words = about.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).join(" ");
  return names().some((name) => ` ${words} `.includes(` ${name.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).join(" ")} `));
}

/** Whether a whole message of the user's is an order to the assistant that names nobody. */
function ordersInChat(text: string, names: () => readonly string[]): boolean {
  const order = text.trim();
  if (DESCRIBES.test(order)) return false;
  if (CHAT_ORDER.test(order)) return true;
  const called = /^call (.+)$/i.exec(order)?.[1].toLowerCase();
  return !!called && ["me", "the user", ...names()].some((who) => called.startsWith(`${who.toLowerCase()} `));
}

/** Whether `text`, a fact on record as the user's, tells the assistant how to act toward them,
 *  on any topic: "Never greet me in Spanish", "Always reply to me in English". `typed`: the
 *  user is on record with it as the whole of a message (RetainedFact.provenAt), so an order
 *  in it is one to the assistant though it names nobody ("Always reply in English", "Avoid
 *  emojis"); of the same words from a model, that is not known. For what keeps
 *  such a rule in force (fact-standoffs.ts); what may not be saved unasked is conductRuleIn's.
 *  In doubt it is none: a rule not seen may be updated like any fact, a fact taken for a rule
 *  would stay when it is over. `names`: what the user is called. */
export function instructsAssistant(text: string, names: () => readonly string[], typed = false): boolean {
  return clausesOf(withoutOpening(text)).some((clause) => ordersAssistant(withoutOpening(clause), names)) || (typed && ordersInChat(withoutOpening(text), names));
}

/** The rules in `text` whose own wording `typed` finds in what the user typed. The
 *  mark a clause ends in is where it was cut, not part of its wording. */
export function typedRulesIn(text: string, typed: (wording: string) => boolean): string[] {
  return conductRulesIn(text).filter((rule) => typed(rule.replace(/[.!?;:,\s]+$/, "")));
}

/** A rule in `next` that `before` did not already hold and the user did not type
 *  (`theirs`, from typedRulesIn). An overwrite of a file carrying an old rule is not
 *  blocked for that rule; only a new one is. */
export function newConductRule(next: string, before: string, theirs: readonly string[] = []): string | undefined {
  return conductRulesIn(next).find((rule) => !(before && before.includes(rule)) && !theirs.some((own) => sameWords(own, rule)));
}

const SENTENCES = /(?<=[.!?])\s+/;
const CLAUSES = /(?<=[.!?;:])\s+/;

/** Text with something to keep: a letter or digit of any script, or an underscore. */
const HAS_CONTENT = /[\p{L}\p{N}_]/u;

/**
 * `text` with its rules for how to treat the user taken out, line by line, for
 * the sweep that cleans what was saved before the write gate (conduct-rule-sweep.ts).
 * A sentence holding such a rule loses every clause that opens as an
 * imperative, since a rule's lead-in ("Keep medical safety framing:") and its
 * parts are imperatives too; the facts around it stay. `keep` spares a rule the
 * user asked for in their own words. A line left with nothing is dropped.
 */
export function withoutConductRules(text: string, keep: (rule: string) => boolean = () => false): { text: string; removed: string[] } {
  const removed: string[] = [];
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const marker = /^[\s\-*•>]*/.exec(line)![0];
    const body = line.slice(marker.length);
    const sentences = body.split(SENTENCES).map((sentence) => {
      const rule = conductRuleIn(sentence);
      if (rule === undefined || keep(rule)) return sentence;
      const kept: string[] = [];
      for (const clause of sentence.split(CLAUSES)) {
        if (!IMPERATIVE.test(clause.trim())) { kept.push(clause); continue; }
        // A lead-in ("Guidance given:") goes with what it introduced.
        if (kept.length > 0 && kept[kept.length - 1].trim().endsWith(":")) removed.push(kept.pop()!.trim());
        removed.push(clause.trim());
      }
      // A kept fact that led into the rule ends where the rule began.
      return kept.join(" ").replace(/[;:,]$/, ".");
    }).filter((sentence) => HAS_CONTENT.test(sentence));
    if (sentences.length === 0 && HAS_CONTENT.test(body)) continue;
    lines.push(marker + sentences.join(" ").replace(/\s+$/, ""));
  }
  return { text: lines.join("\n"), removed };
}
