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
