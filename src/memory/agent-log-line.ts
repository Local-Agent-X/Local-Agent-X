/**
 * How text a model wrote stands in the daily log: a note of memory_save's, or what
 * no longer fitted a profile (write-safely.ts appendAgentLogEntry, the one writer of
 * it). The log also holds the user's lines ("User: …", copied by promotion-gate.ts),
 * and each entry opens with its chat's tag and its time, which is how today_context
 * keeps one chat's entries out of another's. The model's text could spell either, so
 * its line is told apart by how it is written, whatever it says.
 */
import { longLineParts } from "./chunk-documents.js";

const AGENT_MARK = "Agent note: ";
/** Short enough that, with its entry's tags, the search index never cuts a line
 *  (chunk-documents.ts): the part after a cut would stand without its mark. */
const LINE_CHARS = 500;

/** `text` as the agent's: its line breaks are spaces, a time in an entry's brackets
 *  ("[12:00:00]", without which nothing reads as an entry) stands in round ones, and
 *  each line of a long one opens with the mark. "" when there is nothing to write. */
export function agentLogText(text: string): string {
  const line = text.replace(/\s*[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]+\s*/g, " ").replace(/\[(\d{2}:\d{2}:\d{2})\]/g, "($1)").trim();
  return longLineParts(line, LINE_CHARS).map((part) => AGENT_MARK + part).join("\n");
}
