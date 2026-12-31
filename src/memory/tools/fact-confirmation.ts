/**
 * When changing a fact the user told the agent asks them first
 * (ToolDefinition.confirmWithUser → ask-user-gates.ts; Peter, 2026-10-13).
 * "Told by the user" is isUserReported, quoted or paraphrased, or a row with
 * no recorded origin. A fact a model wrote on its own account asks nothing.
 */
import type { ConfirmContext } from "../../types.js";
import type { MemoryIndex } from "../index.js";
import type { RetainedFact } from "../types.js";
import { displayContent, parseFactLine } from "../utils.js";
import { localDate } from "../retrieval-format.js";
import { isUserReported } from "../fact-provenance-label.js";
import { quoteMatcher, sameWords, whatIsNew } from "../owner-quote.js";

type Confirm = (args: Record<string, unknown>, ctx: ConfirmContext) => string | null;

function userTold(memory: MemoryIndex, query: string): RetainedFact | null {
  const { fact } = memory.findOneFact(query);
  return fact && (fact.provenance == null || isUserReported(fact)) ? fact : null;
}

const quoted = (fact: RetainedFact) => `"${displayContent(fact).slice(0, 160)}" (recorded ${localDate(fact.timestamp)})`;

/** forget: qwen3.6:27b, told "you made that up" with the user's own message in
 *  front of it, forgot the true fact in 2 of 3 runs (2023610d). Always asks,
 *  whatever the user's message says: "delete the temp file" is no request to
 *  forget a fact (owner, 2026-12-26). */
export function confirmForget(memory: MemoryIndex): Confirm {
  return (args) => {
    const query = String(args.query || "").trim();
    if (!query) return null;
    const fact = userTold(memory, query);
    return fact ? `The agent wants to forget something you told it: ${quoted(fact)}. Approve only if you want it forgotten.` : null;
  };
}

/**
 * update_fact: the same 27B, refused the forget, reached for update_fact with
 * "This fact was recorded in error and has been retracted by the user." — a
 * deletion by another name, which only a wrong argument name stopped (9115bd39).
 * A correction carries the user's new value ("it's at slip 31 now" → "…slip
 * 31…"), so it runs when what is new in the replacement (whatIsNew) is, word for
 * word, in what they typed or said this turn (owner, 2026-12-26: one word of it in
 * their message let an invented value through). Anything else asks, a replacement
 * that only leaves something out too. Running is not replacing: what they told is
 * ended only on proof that they say the new statement (index-facts-mutate.ts updateFact).
 */
export function confirmUpdate(memory: MemoryIndex): Confirm {
  return (args, { typed = [], onlyIn }) => {
    const query = String(args.query || "").trim();
    const content = String(args.content || "").trim();
    if (!query || !content) return null;
    const fact = userTold(memory, query);
    // As it would be stored: a name's @ is only a mark.
    const next = parseFactLine(`S ${content}`)?.content ?? content;
    if (!fact || sameWords(fact.content, next)) return null;
    const added = whatIsNew(fact.content, next);
    if (added && quoteMatcher(typed)(added)) return null;
    const where = added ? onlyIn?.((text) => quoteMatcher([text])(added)) : undefined;
    return `The agent wants to change something you told it: ${quoted(fact)} → "${content.slice(0, 160)}". `
      + `${added ? `"${added.slice(0, 160)}" is not in your last message, word for word${where ? `: it is only in ${where}` : ""}.` : "It takes something out and adds nothing."} `
      + "Approve only if this is the correction you meant.";
  };
}
