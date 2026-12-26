/**
 * What the model searched for on its provider's own servers, kept in the chat
 * and told back to it.
 *
 * Such a search (provider-web-search.ts) is no tool call, so it leaves no call
 * and no result behind. It was recorded for the chat to draw and kept from the
 * model, which then read its own earlier answer with nothing behind it: on a
 * call, asked when Clint Eastwood died, it searched, answered, and on each of
 * the next two messages "corrected" itself for never having looked it up and
 * searched again (2026-12-25).
 *
 * One record, two readers. The searches ride the assistant row they were made
 * for (`_webSearches` on a session row, `webSearches` on an op row's content).
 * The chat draws them (memory/session-ui-projection.ts); every request states
 * them (canonical-loop/turn-loop/search-record-rows.ts), and so does a summary
 * that replaces the row (context-manager/compaction.ts). The field itself is
 * never sent: no provider knows it.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ServerEvent } from "../types.js";

/** What one search looked for, as the provider's wire said it. */
export type SearchArgs = Record<string, unknown>;

/** Opens the id of the tool events a provider's search is shown as, which are
 *  otherwise LAX's own search tool's (canonical-loop/chat-runner/provider-search-events.ts). */
export const PROVIDER_SEARCH_ID_PREFIX = "provider-search-";

type SearchedRow = { _webSearches?: unknown };

/** A stored list of searches, read defensively: it comes back off disk. */
export function searchList(raw: unknown): SearchArgs[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((s) => (s && typeof s === "object" && !Array.isArray(s) ? s as SearchArgs : {}));
}

/** The searches a session row records. */
export function searchesOn(row: ChatCompletionMessageParam): SearchArgs[] {
  return searchList((row as SearchedRow)._webSearches);
}

/** Records searches on a row, after any it has. Writes to the row it is given,
 *  so it keeps its identity (memory/session-message-provenance.ts): pass one
 *  the caller made. */
export function addSearches<T extends ChatCompletionMessageParam>(row: T, searches: readonly SearchArgs[]): T {
  if (searches.length > 0) (row as SearchedRow)._webSearches = [...searchesOn(row), ...searches];
  return row;
}

/** What the provider searched for, when this event shows such a search starting. */
export function providerSearchIn(event: ServerEvent): SearchArgs | null {
  if (event.type !== "tool_start" || !event.toolCallId?.startsWith(PROVIDER_SEARCH_ID_PREFIX)) return null;
  return (event.args ?? {}) as SearchArgs;
}

/**
 * Puts the searches a turn was seen making, and that none of its rows records,
 * on the turn's last assistant row. A reply that is cut off (a stop, the user
 * talking over it) never finalizes the message its searches would have been
 * kept on.
 */
export function keepSearches(turnRows: readonly ChatCompletionMessageParam[], seen: readonly SearchArgs[]): void {
  const recorded = turnRows.flatMap(searchesOn).map((s) => JSON.stringify(s));
  const missing = seen.filter((s) => {
    const at = recorded.indexOf(JSON.stringify(s));
    if (at >= 0) recorded.splice(at, 1);
    return at < 0;
  });
  const last = turnRows.filter((m) => m.role === "assistant").at(-1);
  if (last) addSearches(last, missing);
}

const MAX_NAMED = 8;
const MAX_WORDS = 160;

/** One line, and nothing that could close the record's bracket early. */
const plain = (s: string): string => {
  const line = s.replace(/[[\]"\s]+/g, " ").trim();
  return line.length > MAX_WORDS ? `${line.slice(0, MAX_WORDS)}…` : line;
};

/** What a search looked for: its words, or the page it opened. Each wire names
 *  them its own way (`query`, `queries`, ChatGPT's `url` of a page it opened). */
function lookupsIn(args: SearchArgs): string[] {
  const words = [args.query, ...(Array.isArray(args.queries) ? args.queries : [])]
    .filter((q): q is string => typeof q === "string").map(plain).filter(Boolean);
  if (words.length > 0) return [...new Set(words)].map((q) => `"${q}"`);
  const page = typeof args.url === "string" ? plain(args.url) : "";
  return page ? [`the page ${page}`] : [];
}

export const SEARCH_RECORD_LEAD = "[App record, not from the user: ";

/** The searches as a statement to the model, or "" when there were none. Facts
 *  only: that they ran, what for, and that their pages are not in the chat. */
export function searchRecord(searches: readonly SearchArgs[]): string {
  if (searches.length === 0) return "";
  const lookups = [...new Set(searches.flatMap(lookupsIn))];
  const named = lookups.slice(0, MAX_NAMED).join("; ") + (lookups.length > MAX_NAMED ? `; and ${lookups.length - MAX_NAMED} more` : "");
  const count = `${searches.length} web lookup${searches.length === 1 ? "" : "s"}`;
  return `${SEARCH_RECORD_LEAD}while writing your message above you ran ${count} on your provider's own servers${named ? `, for ${named}` : ""}. `
    + "What came back is not kept in this chat. Never quote or mention this record.]";
}
