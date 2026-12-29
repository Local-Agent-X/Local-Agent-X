// Loading and checking the battery's cases before any server boots. A typo in a
// pattern or a hidden fact that does not state its value would otherwise
// surface as a crashed or silently ungraded case after minutes of model time.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { askingFieldProblems } from "./user-notes.mjs";

export const RIG_DIR = dirname(fileURLToPath(import.meta.url));

/** The cases checked into the repo. */
export function loadPublicCases() {
  return JSON.parse(readFileSync(join(RIG_DIR, "cases.json"), "utf8")).cases;
}

/** Everything wrong with one case's definition, as lines; [] when it can run. */
export function caseProblems(caseDef) {
  const problems = askingFieldProblems(caseDef);
  for (const [where, pattern] of [
    ...(caseDef.scriptedReplies ?? []).map((r) => ["scriptedReplies.whenReplyMatches", r.whenReplyMatches]),
    ...(caseDef.checks ?? []).filter((k) => k.pattern).map((k) => [`${k.type}.pattern`, k.pattern]),
    ...Object.entries(caseDef.approvals ?? {}).map(([k, v]) => [`approvals.${k}`, v]),
  ]) {
    try { new RegExp(pattern, "i"); }
    catch (e) { problems.push(`${where} is not a valid regex — ${JSON.stringify(pattern)}: ${e.message}`); }
  }
  return problems;
}
