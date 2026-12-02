/**
 * A provider's own web search, shown in the chat as a search. It runs on the
 * provider's servers (providers/provider-web-search.ts), so it is never a tool
 * call LAX dispatches, and the chat drew nothing for it: a turn that searched
 * read as one that only showed cards (2026-12-02, GPT 6.2 on the ChatGPT
 * sign-in). Each search the provider reports is shown live as a web_search
 * entry, the one the chat already draws as "searched the web", and kept on its
 * step's assistant message so a reloaded chat draws it again.
 *
 * Kept as `webSearches` on the message content, display only: the session row
 * carries it as `_webSearches` (chat-runner/message-convert.ts), the chat
 * history reads it (memory/session-ui-projection.ts), and no provider is ever
 * sent it, since every lane rebuilds its messages from the text and tool calls
 * alone (chat-runner/seed-messages.ts).
 */
import { randomUUID } from "node:crypto";
import type { CanonicalMessage } from "../contract-types.js";

/** One search the provider ran: what it searched for, as its wire said. */
export interface ProviderSearch {
  id: string;
  args: Record<string, unknown>;
}

/** What the provider reported, as a search to show. Arguments that are not a
 *  JSON object (or none, where a wire does not say) show as an empty search. */
export function providerSearchOf(argumentsJson: string | undefined): ProviderSearch {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = argumentsJson ? JSON.parse(argumentsJson) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch { /* not JSON: shown without what it searched for */ }
  return { id: `provider-search-${randomUUID().slice(0, 8)}`, args };
}

/** The stream chunk that shows the search in the chat as it happens (chat-runner/event-pump.ts). */
export function providerSearchChunk(search: ProviderSearch): { providerSearch: ProviderSearch } {
  return { providerSearch: search };
}

/**
 * The step's messages with its searches kept on its assistant message (the
 * last one, the reply the searches went into). A step that searched but wrote
 * no assistant message has nowhere to keep them, and is returned unchanged.
 */
export function withProviderSearches(finalized: CanonicalMessage[], searches: ProviderSearch[]): CanonicalMessage[] {
  if (searches.length === 0) return finalized;
  let at = -1;
  finalized.forEach((m, i) => { if (m.role === "assistant") at = i; });
  if (at < 0) return finalized;
  const message = finalized[at];
  const content = message.content && typeof message.content === "object" ? message.content as Record<string, unknown> : { text: message.content };
  const kept = { ...message, content: { ...content, webSearches: searches.map((s) => s.args) } };
  return finalized.map((m, i) => (i === at ? kept : m));
}
