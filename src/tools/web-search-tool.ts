import type { ToolDefinition, ToolResult } from "../types.js";
import { htmlToText } from "../app-renderer/sanitize.js";
// The ONE hardened fetch every off-box read uses: DNS-pinned, private-address
// blocked at connect, every redirect hop re-checked. Search providers are
// public hosts, but a provider redirect is still a redirect.
import { BROWSER_USER_AGENT, canonicalFetch, EgressRedirectBlocked, egressBlockedResult, type CanonicalFetchOptions } from "./web-egress.js";
import { wrapExternalContent } from "../sanitize.js";
import { resolveServiceKey } from "../auth/service-key.js";

interface SearchResult { title: string; url: string; snippet: string }

/** The failures whose message holds a search provider's words, noted where the
 *  words get in. Every other message is this app's or the network's. */
const quotesProvider = new WeakSet<object>();

/** What a failed search's metadata adds when `e`'s message is in the result:
 *  that outside text is (sensitive-read-taint.ts), if it is. */
export function providerWords(e: unknown): { remote_text?: true } {
  return e instanceof Error && quotesProvider.has(e) ? { remote_text: true } : {};
}

/** canonicalFetch to a search provider. A refusal of any address but the one
 *  asked for names a redirect's, which the provider chose. */
export async function providerFetch(url: string, opts: CanonicalFetchOptions): ReturnType<typeof canonicalFetch> {
  try {
    return await canonicalFetch(url, opts);
  } catch (e) {
    if (e instanceof EgressRedirectBlocked && e.blockedUrl !== url) quotesProvider.add(e);
    throw e;
  }
}

/** A provider's reply as JSON. The parser's error for a reply that is not JSON
 *  can quote it, unless the reply was blank; one that cannot be read again to
 *  tell is taken as quoted. */
export async function providerJson(res: { json(): Promise<unknown>; clone?(): { text(): Promise<string> } }): Promise<unknown> {
  const copy = res.clone?.();
  try {
    return await res.json();
  } catch (e) {
    if (e instanceof SyntaxError && (!copy || (await copy.text()).trim() !== "")) quotesProvider.add(e);
    throw e;
  }
}

/** The blocked result of a search whose provider the web-access policy refused. */
export function searchBlocked(e: EgressRedirectBlocked): ToolResult {
  const result = egressBlockedResult(e, "Use results from allowed sites");
  Object.assign(result.metadata!, providerWords(e));
  return result;
}

// DuckDuckGo's own "this search found nothing" page. Any other page with no
// result links is not an answer: it is its bot check (served to LAX on
// 2026-12-02 for every query) or a layout change, and reporting it as "No
// results found." sent the model rewording searches that never ran.
const DDG_NO_RESULTS_RE = /class="no-results"/;
export const DDG_DID_NOT_RUN = "DuckDuckGo sent a page with no results to read (a bot check or a changed page), so the search did not run";

/** A request to DuckDuckGo, for web_search and image_search: a page unless
 *  `headers` asks for something else. An error status throws. */
export async function fetchDuckDuckGo(url: string, signal?: AbortSignal, headers: Record<string, string> = { Accept: "text/html", "Accept-Language": "en-US,en;q=0.9" }) {
  const res = await providerFetch(url, { headers: { "User-Agent": BROWSER_USER_AGENT, ...headers }, signal });
  if (!res.ok) throw new Error(`DuckDuckGo answered HTTP ${res.status}`);
  return res;
}

async function searchDDG(query: string, max: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const html = await (await fetchDuckDuckGo(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, signal)).text();
  const results: SearchResult[] = [];
  const blockRe = /<a rel="nofollow" class="result__a" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<a class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html)) && results.length < max) {
    const url = decodeURIComponent(m[1].replace(/.*uddg=/, "").replace(/&.*/, ""));
    results.push({ title: htmlToText(m[2]), url, snippet: htmlToText(m[3]) });
  }
  if (!results.length && !DDG_NO_RESULTS_RE.test(html)) throw new Error(DDG_DID_NOT_RUN);
  return results;
}

async function searchBrave(query: string, max: number, apiKey: string, signal?: AbortSignal): Promise<SearchResult[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${max}`;
  const res = await providerFetch(url, {
    headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json", "X-Subscription-Token": apiKey },
    signal,
  });
  const json = (await providerJson(res)) as { web?: { results?: { title: string; url: string; description: string }[] } };
  return (json.web?.results ?? []).slice(0, max).map(r => ({ title: r.title, url: r.url, snippet: r.description }));
}

function formatResults(results: SearchResult[]): string {
  if (!results.length) return "No results found.";
  return results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`).join("\n\n");
}

type Provider = "brave" | "ddg";

async function runProvider(p: Provider, query: string, max: number, braveKey: string | undefined, signal: AbortSignal): Promise<SearchResult[]> {
  if (p === "brave") return braveKey ? searchBrave(query, max, braveKey, signal) : [];
  return searchDDG(query, max, signal);
}

// Run one query down the provider chain, falling through to the next provider
// when one errors or returns nothing. Throws only if every provider errored.
async function searchOneQuery(query: string, max: number, chain: Provider[], braveKey: string | undefined, signal: AbortSignal): Promise<SearchResult[]> {
  let lastErr: unknown;
  for (const p of chain) {
    try {
      const r = await runProvider(p, query, max, braveKey, signal);
      if (r.length) return r;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  return [];
}

// URL identity for dedup: drop fragment + trailing slash, lowercase host. Keeps
// the query string (distinct ?id= pages are distinct). Falls back to the raw
// string for unparseable URLs so they still collapse against exact dupes.
export function canonicalUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return url.trim();
  }
}

export function dedupeResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of results) {
    if (!r.url) continue;
    const key = canonicalUrl(r.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export const webSearchTool: ToolDefinition = {
  name: "web_search",
  compactDescription: "Search the web for a fact you lack, not to explain text you were given. One `query`, or several `queries` (parallel, merged, deduped). Returns titles, URLs, snippets.",
  effect: { class: "read-only" },
  description: "Search the internet for a fact you lack. Text the user pasted, or something you already know, is answered without searching: explaining pasted lyrics, code or a document needs no search. Pass a single `query`, or several in `queries` to fan out and search them in parallel — results are merged and deduplicated. Returns titles, URLs, and snippets. When search comes back empty or unavailable, answer with what you have and mark the unverified part as unconfirmed; don't reword the same search or chase it across other sites.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Single search query. Use this or `queries`." },
      queries: { type: "array", items: { type: "string" }, description: "Multiple queries to run in parallel (fan-out). Use for broad or deep research; results merge and dedupe by URL." },
      max_results: { type: "number", description: "Max results to return (default 8, max 20)" },
    },
    required: [],
  },
  async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const single = String(args.query ?? "").trim();
    const multi = Array.isArray(args.queries) ? args.queries.map(q => String(q ?? "").trim()) : [];
    const queries = [...new Set([single, ...multi].filter(Boolean))];
    if (!queries.length) return { content: "Error: query or queries is required.", isError: true };
    const max = Math.min(Math.max(Number(args.max_results) || 8, 1), 20);
    const timeout = AbortSignal.timeout(15_000);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const braveKey = resolveServiceKey("BRAVE_API_KEY");
    const chain: Provider[] = braveKey ? ["brave", "ddg"] : ["ddg"];

    const settled = await Promise.allSettled(queries.map(q => searchOneQuery(q, max, chain, braveKey, merged)));
    const all: SearchResult[] = [];
    let anyFulfilled = false;
    let firstErr = "";
    let words: ReturnType<typeof providerWords> = {};
    let blocked: EgressRedirectBlocked | null = null;
    for (const s of settled) {
      if (s.status === "fulfilled") { anyFulfilled = true; all.push(...s.value); }
      else {
        if (!blocked && s.reason instanceof EgressRedirectBlocked && s.reason.action) blocked = s.reason;
        if (!firstErr) { firstErr = s.reason instanceof Error ? s.reason.message : String(s.reason); words = providerWords(s.reason); }
      }
    }
    // The provider is off the strict-mode allowlist: the same blocked result
    // the dispatch gate emits for web_fetch, so the chat offers "Allow & retry".
    if (!anyFulfilled && blocked) return searchBlocked(blocked);
    // Every provider failed: search itself is down, which is not a query that
    // found nothing. Rewording will not help, so the result says so.
    if (!anyFulfilled) {
      return {
        content: `Search unavailable: ${firstErr || "no provider answered"}. Rewording the query will not help. ` +
          "Answer from what you already have and mark anything unverified as unconfirmed.",
        isError: true,
        ...(words.remote_text ? { metadata: words } : {}),
      };
    }
    // Titles and snippets are text a search engine scraped off arbitrary
    // pages: external content, fenced like a fetched page so an instruction
    // planted in a snippet is marked, not obeyed.
    return { content: wrapExternalContent(formatResults(dedupeResults(all).slice(0, max)), "web_search", { query: queries.join(" | ") }) };
  },
};

export const webSearchToolEnhancements = {
  category: "web",
  tags: ["search", "web", "internet", "google", "browse"],
  readOnly: true,
  concurrencySafe: true,
  searchHint: "search the web internet for information",
};
