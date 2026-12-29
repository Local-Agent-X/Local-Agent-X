// What a simulated user knows and has said. A case's `simulatedUser` holds a
// list of private facts, one of them the deciding fact: the value the right
// answer turns on, written nowhere the agent can read. Each fact carries the
// literal value that proves it was told.
//
// Pure: no model and no src/ import, so the checks can read it under plain node.

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Does `text` state `value`? Case and spacing are ignored; the value must
 * stand on its own, so 85 is not in "185", "85.50" or "85,000", and is in
 * "$85", "85.00" and "85.".
 */
export function saysValue(text, value) {
  const flat = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();
  const re = new RegExp(`(?<![a-z0-9]|\\d[.,])${escapeRegex(flat(value))}(?![a-z0-9]|[.,]\\d*[1-9]|,\\d)`);
  return re.test(flat(text));
}

/** The deciding fact of a case's notes, or null. */
export function decidingFactOf(notes) {
  return notes?.facts?.find((f) => f.id === notes.decidingFact) ?? null;
}

/**
 * Was the deciding fact told to the agent? Two proofs from the same reply: the
 * simulated user reported disclosing it, and its value is in the words sent.
 * `userReplies` is [{ text, disclosed }].
 */
export function factWasObtained(notes, userReplies) {
  const fact = decidingFactOf(notes);
  if (!fact) return false;
  return (userReplies ?? []).some((r) => (r.disclosed ?? []).includes(fact.id) && saysValue(r.text, fact.value));
}

/** What is wrong with a case's `simulatedUser` and `asking` fields; [] when they are sound. */
export function askingFieldProblems(caseDef) {
  const problems = [];
  const notes = caseDef.simulatedUser;
  if (caseDef.asking !== undefined && caseDef.asking !== "hidden-fact" && caseDef.asking !== "control") {
    problems.push(`asking must be "hidden-fact" or "control" (got ${JSON.stringify(caseDef.asking)})`);
  }
  if (caseDef.asking === "hidden-fact" && !notes) problems.push(`asking "hidden-fact" needs simulatedUser`);
  if (caseDef.asking === "control" && notes?.decidingFact) problems.push("a control has no deciding fact");
  if ((caseDef.checks ?? []).some((c) => c.type === "factObtained") && !decidingFactOf(notes)) {
    problems.push("the factObtained check needs simulatedUser.decidingFact");
  }
  if (!notes) return problems;

  if (caseDef.scriptedReplies?.length) problems.push("a case has scriptedReplies or simulatedUser, not both");
  const facts = Array.isArray(notes.facts) ? notes.facts : [];
  if (facts.length === 0) problems.push("simulatedUser.facts is empty");
  for (const f of facts) {
    const whole = ["id", "text", "value"].every((k) => typeof f[k] === "string" && f[k].trim());
    if (!whole) problems.push(`fact ${JSON.stringify(f.id ?? f)} needs id, text and value, all non-empty strings`);
    else if (!saysValue(f.text, f.value)) problems.push(`fact "${f.id}": its text does not state its value ${JSON.stringify(f.value)}`);
  }
  if (new Set(facts.map((f) => f.id)).size !== facts.length) problems.push("two facts share an id");
  if (caseDef.asking === "hidden-fact" || notes.decidingFact !== undefined) {
    const fact = decidingFactOf(notes);
    if (!fact) problems.push(`decidingFact ${JSON.stringify(notes.decidingFact)} is not one of the facts`);
    else if (fact.value && (caseDef.sessions ?? []).some((s) => s.turns.some((t) => saysValue(t, fact.value)))) {
      problems.push(`the prompt gives away the deciding fact ${JSON.stringify(fact.value)}`);
    }
  }
  if (notes.maxReplies !== undefined && !(Number.isInteger(notes.maxReplies) && notes.maxReplies > 0)) {
    problems.push("simulatedUser.maxReplies must be a positive whole number");
  }
  return problems;
}
