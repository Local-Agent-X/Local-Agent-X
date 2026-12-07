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
 * through when it is the user's own word (origin user_statement), and skips
 * stores that hold the assistant's own rules on purpose (assistantRules).
 */

const IMPERATIVE = /^(?:do not|don't|dont|never|always|keep|only|avoid|make sure|be sure to|remember to|encourage|remind|recommend|advise|refer|defer|warn|caution|redirect|stick to|limit)\b/i;

// Advising the user personally. Broad words ("safety", "medical", "framing",
// "recommend", "dose") are left out: "Keep FDA-compliant framing in store ads"
// and "do not make high-dose melatonin the default" are business notes, not a
// stance on the user (both sat in this user's memory, 2026-12-07).
const ADVISING = /\b(?:prescrib\w*|advice|clinician\w*|doctor\w*|physician\w*|warn\w*|disclaim\w*|caution\w*|pharmacist\w*|consult\w*|sanity-check\w*)\b/i;

/** The first clause of `text` that is a rule for how to treat the user, or
 *  undefined when there is none. Clauses split at sentence ends, semicolons
 *  and line breaks; list markers are ignored. */
export function conductRuleIn(text: string): string | undefined {
  for (const raw of text.split(/(?<=[.!?;:])\s+|\n+/)) {
    const clause = raw.replace(/^[\s\-*•>]+/, "").trim();
    if (IMPERATIVE.test(clause) && ADVISING.test(clause)) return clause;
  }
  return undefined;
}

/** A rule in `next` that `before` did not already hold. An overwrite of a
 *  file carrying an old rule is not blocked for that rule; only a new one is. */
export function newConductRule(next: string, before: string): string | undefined {
  const rule = conductRuleIn(next);
  if (rule === undefined || !before) return rule;
  for (const raw of next.split(/(?<=[.!?;:])\s+|\n+/)) {
    const clause = raw.replace(/^[\s\-*•>]+/, "").trim();
    if (conductRuleIn(clause) !== undefined && !before.includes(clause)) return clause;
  }
  return undefined;
}
