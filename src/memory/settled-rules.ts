/**
 * What became of the lines of a profile, an agent's notes or a project's brief that
 * contradict (personality.ts, personality-confirmed.ts), and how that is told. Every
 * tool that saves to one of them says it in these words, so no model reports as saved
 * a line that was not kept.
 */
import { hasNegation } from "./contradiction-sweep.js";
import { ruleBulletOf } from "./profile-text.js";

/** `line` against `other`: `line` left the file because the user now says `other`
 *  ("retired"), or because `other` stands ("dropped"), or it stands beside `other` ("both").
 *  `why`, for a rule the user is proven to say: the classifier judged that the two
 *  contradict ("judged"), or could not be asked ("unjudged"). */
export interface SettledRule { line: string; other: string; outcome: "retired" | "dropped" | "both"; why?: "judged" | "unjudged" }

const ASK = "Ask the user which one stands.";

/** What the agent is told after it saved `written`, "" when every line of it was kept and
 *  none was taken out: one not kept, or left beside its opposite, is the user's to decide. */
export function settledRulesNote(settled: readonly SettledRule[], written: string): string {
  const own = new Set(written.split("\n").map(ruleBulletOf));
  return [...new Set(settled.map(({ line, other, outcome, why }) => {
    if (outcome === "retired") return `\nRetired "${line}": the user has now said the opposite.`;
    if (outcome === "both") {
      if (!own.has(line)) return "";
      return why === "unjudged" ? `\nBoth kept: "${line}", which the user now says, and "${other}". Whether they contradict could not be judged. ${ASK}`
        : `\nBoth kept: "${line}" and "${other}" may contradict. ${ASK}`;
    }
    if (!own.has(line)) return `\nTaken out: "${line}". It contradicts "${other}".`;
    if (why === "judged") return `\nNOT kept: "${line}". The user did say it, but the file also says "${other}", which was judged to contradict it. ${ASK}`;
    const unproven = hasNegation(other) && !hasNegation(line)
      ? ", and it is not proven that the user now says exactly that: the save has to quote their newest message, and that has to say it, best word for word and nothing else" : "";
    return `\nNOT kept: "${line}". The file says "${other}"${unproven}. ${ASK}`;
  }))].join("");
}
