/**
 * Whether a research worker's sources are ones it saw.
 *
 * A worker's report reached the chat with its citations unchecked (worker
 * parity audit, gap 34): the prompt tells the chat to verify what it repeats,
 * as Claude Code's does, but a link the worker never opened or saw in a
 * search reads exactly like one it read. That much is a fact the harness can
 * check: each link in the report is looked for in everything the run took
 * in (its brief, its tool calls and their results). One found nowhere is
 * named to the chat as unsourced. A link that was seen is not proof that it
 * says what the report claims; the note says only what was checked.
 */

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`)\]}]+/gi;

/** A link as the check compares it: no fragment, no trailing punctuation or
 *  slash, host lowercased. */
export function normalizedLink(url: string): string {
  let u = url.replace(/[.,;:!?]+$/, "").replace(/#.*$/, "");
  u = u.replace(/^(https?:\/\/)([^/?]+)/i, (_m, scheme: string, host: string) => `${scheme.toLowerCase()}${host.toLowerCase()}`);
  return u.replace(/\/+$/, "");
}

function linksIn(text: string): string[] {
  return [...new Set((text.match(URL_IN_TEXT) ?? []).map(normalizedLink))];
}

type RunMessage = { role?: unknown; content?: unknown };

/** Everything the run took in: every message but the worker's own prose. */
function takenIn(messages: readonly RunMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") { parts.push(typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")); continue; }
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as Array<{ type?: string }>) if (block?.type !== "text") parts.push(JSON.stringify(block));
  }
  // Escaped slashes in stringified JSON, and JSON's escaping of the rest, are
  // undone so a link reads as it does in the report.
  return parts.join("\n").replace(/\\\//g, "/").replace(/\\u0026/g, "&");
}

/** The links `report` cites that appear nowhere in what the run took in. */
export function unseenCitations(report: string, messages: readonly RunMessage[]): { cited: number; unseen: string[] } {
  const cited = linksIn(report);
  if (cited.length === 0) return { cited: 0, unseen: [] };
  const seen = new Set(linksIn(takenIn(messages)));
  return { cited: cited.length, unseen: cited.filter((link) => !seen.has(link)) };
}

/** The line the chat reads above a research report; "" when it cites nothing. */
export function citationNote(report: string, messages: readonly RunMessage[]): string {
  const { cited, unseen } = unseenCitations(report, messages);
  if (cited === 0) return "";
  if (unseen.length === 0) {
    return `[Harness check: all ${cited} cited link(s) appeared in what this worker searched or opened. That they say what the report claims is not checked.]\n\n`;
  }
  return `[Harness check: ${unseen.length} of ${cited} cited link(s) appeared nowhere in what this worker searched or opened, so nothing backs them: ${unseen.join(", ")}. Treat those as unsourced; do not repeat them as sources.]\n\n`;
}

/** A finished run's report as the chat reads it: a research worker's with the
 *  check above it, any other kind's as it is. */
export function withCitationCheck(role: string, report: string, messages: readonly RunMessage[]): string {
  return role === "research" ? citationNote(report, messages) + report : report;
}
