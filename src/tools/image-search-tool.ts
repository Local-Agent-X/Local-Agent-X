import type { ToolDefinition, ToolResult } from "../types.js";
import { BROWSER_USER_AGENT, EgressRedirectBlocked } from "./web-egress.js";
import { DDG_DID_NOT_RUN, fetchDuckDuckGo, providerFetch, providerJson, providerWords, searchBlocked } from "./web-search-tool.js";
import { wrapExternalContent } from "../sanitize.js";
import { resolveServiceKey } from "../auth/service-key.js";

/**
 * image_search — find DIRECT image URLs on the web so the agent can embed them
 * into documents/decks (the create-tools' `image` / `images` params fetch the
 * URL through the SSRF-hardened acquirer). Mirrors web_search's provider-chain
 * shape; falls through provider→provider on empty/error.
 *
 * Provider chain: Brave Images (if BRAVE_API_KEY) → DuckDuckGo → Wikimedia
 * Commons (keyless, license-clean — the always-available safety net).
 */

export interface ImageHit {
  url: string;
  title: string;
  width: number;
  height: number;
  source: string;
  /** Search-engine CDN copy (thumbnail/proxy). Origin news/commerce CDNs
   *  routinely tarpit non-browser TLS fingerprints; the engine's own CDN
   *  serves everyone — this is the auto-fallback the acquirer uses. */
  fallback?: string;
  /** The web page the picture is on (Brave, DuckDuckGo). */
  page?: string;
}

const enc = encodeURIComponent;

async function braveImages(query: string, max: number, apiKey: string, signal: AbortSignal): Promise<ImageHit[]> {
  const res = await providerFetch(`https://api.search.brave.com/res/v1/images/search?q=${enc(query)}&count=${max}`, {
    headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json", "X-Subscription-Token": apiKey }, signal,
  });
  const json = (await providerJson(res)) as { results?: { title?: string; url?: string; thumbnail?: { src?: string }; properties?: { url?: string } }[] };
  return (json.results ?? []).slice(0, max).flatMap((r) => {
    const url = r.properties?.url ?? r.thumbnail?.src;
    const thumb = r.thumbnail?.src;
    return url ? [{ url, title: r.title ?? "", width: 0, height: 0, source: r.url ?? "brave", fallback: thumb && thumb !== url ? thumb : undefined, page: r.url }] : [];
  });
}

async function ddgImages(query: string, max: number, signal: AbortSignal): Promise<ImageHit[]> {
  // DDG's image endpoint needs a `vqd` token minted by the HTML search page.
  const tokenRes = await fetchDuckDuckGo(`https://duckduckgo.com/?q=${enc(query)}&iax=images&ia=images`, signal);
  const vqd = (await tokenRes.text()).match(/vqd=["']?([\d-]+)["']?/)?.[1];
  if (!vqd) throw new Error(DDG_DID_NOT_RUN);
  const res = await fetchDuckDuckGo(`https://duckduckgo.com/i.js?l=us-en&o=json&q=${enc(query)}&vqd=${vqd}&f=,,,&p=1`, signal,
    { Accept: "application/json", Referer: "https://duckduckgo.com/" });
  // A body that is not JSON is the bot check's page; one that failed to arrive keeps its own error.
  const json = (await res.json().catch((e) => { if (e instanceof SyntaxError) return {}; throw e; })) as { results?: { image: string; thumbnail?: string; title?: string; width?: number; height?: number; source?: string; url?: string }[] };
  if (!json.results) throw new Error(DDG_DID_NOT_RUN);
  return json.results.slice(0, max).map((r) => ({
    url: r.image, title: r.title ?? "", width: r.width ?? 0, height: r.height ?? 0, source: r.source ?? "duckduckgo",
    fallback: r.thumbnail && r.thumbnail !== r.image ? r.thumbnail : undefined,
    ...(r.url ? { page: r.url } : {}),
  }));
}

async function wikimediaImages(query: string, max: number, signal: AbortSignal): Promise<ImageHit[]> {
  // iiurlwidth mints a server-side scaled thumb — the fallback that also
  // rescues originals past the acquirer's 10MB/4096px caps.
  const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6` +
    `&gsrsearch=${enc(query)}&gsrlimit=${max}&prop=imageinfo&iiprop=url|size|mime&iiurlwidth=1600&format=json&origin=*`;
  const res = await providerFetch(url, { headers: { "User-Agent": BROWSER_USER_AGENT, Accept: "application/json" }, signal });
  const json = (await providerJson(res)) as { query?: { pages?: Record<string, { title: string; imageinfo?: { url: string; thumburl?: string; width: number; height: number; mime: string }[] }> } };
  const pages = json.query?.pages ? Object.values(json.query.pages) : [];
  const out: ImageHit[] = [];
  for (const p of pages) {
    const info = p.imageinfo?.[0];
    // Only embeddable raster types — svg/tiff/pdf can't be embedded directly.
    if (!info || !/image\/(png|jpeg|gif|webp)/.test(info.mime)) continue;
    out.push({
      url: info.url, title: p.title.replace(/^File:/, ""), width: info.width, height: info.height, source: "Wikimedia Commons",
      fallback: info.thumburl && info.thumburl !== info.url ? info.thumburl : undefined,
    });
  }
  return out.slice(0, max);
}

type Provider = "brave" | "ddg" | "wikimedia";

/** Web image results for a query from the general search engines (Brave when
 *  keyed, then DuckDuckGo): the first that answers. No Wikimedia, whose
 *  license-clean files are the wrong pictures for a product or a place. Empty
 *  when none answers. */
export async function searchWebImages(query: string, max: number, signal: AbortSignal): Promise<ImageHit[]> {
  const key = resolveServiceKey("BRAVE_API_KEY");
  for (const p of (key ? ["brave", "ddg"] : ["ddg"]) as Provider[]) {
    try {
      const hits = dedupe(await run(p, query, max, key, signal));
      if (hits.length) return hits.slice(0, max);
    } catch { /* that engine failed or was refused: the next one answers */ }
  }
  return [];
}

async function run(p: Provider, q: string, max: number, key: string | undefined, signal: AbortSignal): Promise<ImageHit[]> {
  if (p === "brave") return key ? braveImages(q, max, key, signal) : [];
  if (p === "ddg") return ddgImages(q, max, signal);
  return wikimediaImages(q, max, signal);
}

function dedupe(hits: ImageHit[]): ImageHit[] {
  const seen = new Set<string>();
  return hits.filter((h) => h.url && /^https?:\/\//i.test(h.url) && !seen.has(h.url) && seen.add(h.url));
}

function format(hits: ImageHit[]): string {
  if (!hits.length) return "No images found.";
  const lines = hits.map((h, i) => {
    const dims = h.width && h.height ? ` (${h.width}×${h.height})` : "";
    const fb = h.fallback ? `\n   fallback_source: ${h.fallback}` : "";
    return `${i + 1}. ${h.url}${dims}${h.title ? ` — ${h.title}` : ""} [${h.source}]${fb}`;
  });
  return "Direct image URLs — to embed, pass one as the `source` of an `image` " +
    "(presentation slide) or `images` entry (document/pdf/spreadsheet). " +
    "ALWAYS pass the listed fallback_source too: if the origin site blocks or stalls the fetch, " +
    "the fallback (the search engine's own CDN copy) is embedded automatically and the switch is reported.\n\n" +
    lines.join("\n");
}

export const imageSearchTool: ToolDefinition = {
  name: "image_search",
  description:
    "Search the web for IMAGES and get back direct image URLs. Use this when a document, " +
    "slide deck, or PDF would benefit from a relevant photo/diagram — find an image here, then " +
    "embed it by passing its URL as an image `source` to the document / presentation / " +
    "pdf / spreadsheet tools, plus the listed fallback URL as `fallback_source` (auto-used " +
    "if the origin blocks the fetch). Prefer landscape, high-resolution results. Returns URLs with dimensions.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "What the image should depict, e.g. 'modern office building exterior'" },
      max_results: { type: "number", description: "Max images to return (default 8, max 20)" },
    },
    required: ["query"],
  },
  async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const query = String(args.query ?? "").trim();
    if (!query) return { content: "Error: query is required.", isError: true };
    const max = Math.min(Math.max(Number(args.max_results) || 8, 1), 20);
    const timeout = AbortSignal.timeout(15_000);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const key = resolveServiceKey("BRAVE_API_KEY");
    const chain: Provider[] = key ? ["brave", "ddg", "wikimedia"] : ["ddg", "wikimedia"];

    let lastErr = "";
    let words: ReturnType<typeof providerWords> = {};
    let blocked: EgressRedirectBlocked | null = null;
    for (const p of chain) {
      try {
        const hits = dedupe(await run(p, query, max, key, merged));
        // Titles come from the provider's index of arbitrary pages: external
        // content, fenced like a fetched page.
        if (hits.length) return { content: wrapExternalContent(format(hits.slice(0, max)), "image_search", { query }), metadata: { provider: p, count: hits.length } };
      } catch (e) {
        if (!blocked && e instanceof EgressRedirectBlocked && e.action) blocked = e;
        lastErr = e instanceof Error ? e.message : String(e);
        words = providerWords(e);
      }
    }
    // Every provider the chain reached was refused by the strict-mode
    // allowlist (or failed): name the first refused host so the user can allow it.
    if (blocked) return searchBlocked(blocked);
    return { content: lastErr ? `Image search failed: ${lastErr}` : "No images found.", isError: !!lastErr, ...(words.remote_text ? { metadata: words } : {}) };
  },
};

export const imageSearchToolEnhancements = {
  category: "web",
  tags: ["image", "images", "search", "photo", "picture", "web"],
  readOnly: true,
  concurrencySafe: true,
  searchHint: "search the web for images / photos to embed in documents",
};
