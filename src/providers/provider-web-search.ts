/**
 * Web search on the model's own provider. A provider that runs search on its
 * servers (Claude's web search, OpenAI's on the ChatGPT sign-in, Google
 * Search grounding on Gemini) answers from live pages in seconds; LAX's own
 * web_search tool reads a search engine's results page, which a bot check can
 * blank for every query (2026-12-02: two minutes, ten steps and no answer).
 * So a turn that offers web_search searches on its provider when the provider
 * has one, and LAX's tool stays for the rest.
 *
 * What it trades: the provider's servers run the search, so LAX's web-access
 * allowlist never sees those requests and its untrusted-content wrapper never
 * marks what comes back. The session is still recorded as having taken in web
 * content (the loop records a provider's search as the provider-run tool
 * PROVIDER_SEARCH_TOOL, which data-lineage/external.ts counts as external), and
 * fetching a page stays on LAX's web_fetch, under every LAX control. In strict
 * web access the owner limited which sites can be reached, so there the
 * provider's search is off and LAX's own tool, held to the allowlist, searches.
 *
 * Owns that choice only. Each lane adds its provider's tool where it builds
 * the request (the files named in SEARCH_BY_LANE).
 */
import { loadEgressMode } from "../security/layer/security-config.js";

/** LAX's own search tool: offered on a turn, it is what says the turn may search. */
export const LAX_SEARCH_TOOL = "web_search";

/** The name a provider's own search is reported under as it runs, on every
 *  lane: the Claude CLI's own name for it, which op categories and
 *  data-lineage/external.ts already read as a provider-run web tool. */
export const PROVIDER_SEARCH_TOOL = "WebSearch";

/** What the chat's entry for a provider's search says it did: it is shown
 *  under LAX_SEARCH_TOOL (canonical-loop/chat-runner/provider-search-events.ts,
 *  and memory/session-ui-projection.ts for a reloaded chat). */
export const PROVIDER_SEARCH_RESULT = "Searched the web on the model provider's own servers.";

/** Each way LAX reaches a model. */
export type SearchLane = "claude-cli" | "claude-api" | "codex" | "xai" | "gemini" | "openai-compatible" | "ollama";

/** How each lane searches: the provider's own search (where it is added), or
 *  LAX's web_search and why the provider's cannot be used there. */
export const SEARCH_BY_LANE: Record<SearchLane, { provider: string } | { lax: string }> = {
  "claude-cli": { provider: "anthropic-client/stream-cli/cli-args.ts: the CLI's WebSearch tool" },
  "claude-api": { provider: "anthropic-client/stream-api.ts: the web_search server tool" },
  codex: { provider: "codex-client/request.ts: the Responses API web_search tool" },
  xai: { provider: "providers/adapters/xai-responses.ts: Grok's web_search, on xAI's Responses API" },
  gemini: { provider: "canonical-loop/adapters/gemini-native-transport.ts: Google Search grounding" },
  "openai-compatible": {
    lax: "Chat Completions has no hosted search tool beside function tools: OpenAI's is on the Responses API "
      + "(the ChatGPT sign-in lane, codex; an OpenAI API key stays on Chat Completions), and a local, "
      + "Cerebras or custom endpoint has none",
  },
  ollama: { lax: "a local model has no provider to search for it" },
};

/** False in strict web access, where only allowlisted sites may be reached. */
export function providerSearchAllowed(): boolean {
  return loadEgressMode() !== "strict";
}

/** Does this turn search on its provider? Only when the turn offers LAX's
 *  search tool (a role without search gains none), web access is not strict,
 *  and the lane has a provider search. */
export function searchesOnProvider(lane: SearchLane, toolNames: readonly string[] | undefined): boolean {
  return "provider" in SEARCH_BY_LANE[lane] && !!toolNames?.includes(LAX_SEARCH_TOOL) && providerSearchAllowed();
}

/** The turn's tools without LAX's search, for a lane whose provider searches instead. */
export function withoutLaxSearch<T extends { name: string }>(tools: readonly T[]): T[] {
  return tools.filter((tool) => tool.name !== LAX_SEARCH_TOOL);
}
