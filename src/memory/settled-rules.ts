/**
 * What became of the lines of a profile, an agent's notes or a project's brief that
 * contradict (personality.ts, personality-confirmed.ts), and how that is told. Every
 * tool that saves to one of them says it in these words, so no model reports as saved
 * a line that was not kept.
 */
import { hasNegation } from "./contradiction-sweep.js";
import { ruleBulletOf } from "./profile-text.js";

/** `line` against `other`: `line` left the file because the user now says `other`
 *  ("retired"), or because `other` stands ("dropped"), or it stands beside `other` ("both"). */
export interface SettledRule { line: string; other: string; outcome: "retired" | "dropped" | "both" }

/** What the agent is told after it saved `written`, "" when every line of it was kept and
 *  none was taken out: one not kept, or left beside its opposite, is the user's to decide. */
export function settledRulesNote(settled: readonly SettledRule[], written: string): string {
  const own = new Set(written.split("\n").map(ruleBulletOf));
  return [...new Set(settled.map(({ line, other, outcome }) => {
    if (outcome === "retired") return `\nRetired "${line}": the user has now said the opposite.`;
    if (outcome === "both") return own.has(line) ? `\nBoth kept: "${line}" and "${other}" may contradict. Ask the user which one stands.` : "";
    if (!own.has(line)) return `\nTaken out: "${line}". It contradicts "${other}".`;
    const why = hasNegation(other) && !hasNegation(line) ? ", and the user's newest message is not that rule, word for word and nothing else" : "";
    return `\nNOT kept: "${line}". The file says "${other}"${why}. Ask the user which one stands.`;
  }))].join("");
}
