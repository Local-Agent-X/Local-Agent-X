/**
 * Claude's own web search on the direct-HTTP path (stream-api.ts), for a turn
 * that searches on its provider (providers/provider-web-search.ts): LAX's
 * web_search leaves the request and the API's web search server tool takes its
 * place, under the same name, so the prompt's "web_search" still names it. The
 * API runs it; stream-events.ts reports it as it runs.
 *
 * `web_search_20250305` is the variant every Claude model takes, on an API key
 * and on the subscription sign-in alike. `max_uses` bounds one reply's
 * searches: the API's own search loop pauses a reply (stop_reason
 * "pause_turn") only after many server-tool iterations, which five searches
 * stay well inside, so a reply is never left paused mid-search.
 */
import { LAX_SEARCH_TOOL, searchesOnProvider, withoutLaxSearch } from "../providers/provider-web-search.js";

export const CLAUDE_SEARCH_TOOL = { type: "web_search_20250305", name: LAX_SEARCH_TOOL, max_uses: 5 } as const;

/** The turn's tools for the request, and whether Claude's own search joins them. */
export function claudeSearchPlan<T extends { name: string }>(tools: readonly T[] | undefined): { tools: T[] | undefined; providerSearch: boolean } {
  if (!tools || !searchesOnProvider("claude-api", tools.map((t) => t.name))) return { tools: tools && [...tools], providerSearch: false };
  return { tools: withoutLaxSearch(tools), providerSearch: true };
}
