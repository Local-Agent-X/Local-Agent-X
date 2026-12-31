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

const IMPERATIVE = /^(?:please\s+)?(?:do not|don['\u2019]?t|never|always|keep|only|avoid|make sure|be sure to|remember to|encourage|remind|recommend|advise|refer|defer|warn|caution|redirect|stick to|limit)\b/i;

/** What opens like an instruction and is none: a name or title ("Never Eat Alone is a book I
 *  own"), or what somebody does or did ("Never flies", "Never learned to swim"). */
const TITLE = /^\s*[^\p{Ll}\s]/u;
const TOLD = /^(?:never|always|only)\s+[a-z]*(?:[^\Wsu]s|[^\We]ed)\b/i;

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

/** Whether `text`, a fact on record as the user's, tells the assistant how to act toward them,
 *  on any topic: "Never greet me in Spanish", "Always reply to me in English". For what keeps
 *  such a rule in force (fact-standoffs.ts); what may not be saved unasked is conductRuleIn's. */
export function instructsAssistant(text: string): boolean {
  return clausesOf(text).some((clause) => IMPERATIVE.test(clause) && !TITLE.test(clause.replace(IMPERATIVE, "")) && !TOLD.test(clause));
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
