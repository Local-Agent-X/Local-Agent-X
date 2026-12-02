// web_search seam tests: provider fallback (Brave errors → DDG) and fan-out
// dedup (overlapping URLs across queries collapse to one). Both exercise the
// real execute() path with a mocked global fetch — no network.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { collectArgViolations } from "../tool-execution/arg-validation.js";
import { webSearchTool, dedupeResults, canonicalUrl } from "./web-search-tool.js";

// The tool reaches the providers through the hardened fetch (web-egress.ts),
// never the global: the tests stand in for that module and answer through
// `fetchStub`, so a test that set globalThis.fetch would prove nothing.
const { fetchStub } = vi.hoisted(() => ({ fetchStub: { fn: null as null | ((url: string, init?: unknown) => Promise<Response>) } }));
vi.mock("./web-egress.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("./web-egress.js")>()), canonicalFetch: (url: string, init?: unknown) => fetchStub.fn!(url, init) }));
import { EgressRedirectBlocked } from "./web-egress.js";

function ddgHtml(items: { url: string; title: string; snippet: string }[]): string {
  return items
    .map(
      i =>
        `<a rel="nofollow" class="result__a" href="https://duckduckgo.com/l/?uddg=${encodeURIComponent(i.url)}&rut=x">${i.title}</a>` +
        `<a class="result__snippet" href="#">${i.snippet}</a>`,
    )
    .join("\n");
}

function braveJson(items: { url: string; title: string; description: string }[]) {
  return { web: { results: items } };
}

const origKey = process.env.BRAVE_API_KEY;

afterEach(() => {
  fetchStub.fn = null;
  if (origKey === undefined) delete process.env.BRAVE_API_KEY;
  else process.env.BRAVE_API_KEY = origKey;
  vi.restoreAllMocks();
});

describe("canonicalUrl", () => {
  it("collapses trailing slash, fragment, and host case", () => {
    expect(canonicalUrl("https://Example.com/path/#frag")).toBe(canonicalUrl("https://example.com/path"));
  });
  it("keeps distinct query strings distinct", () => {
    expect(canonicalUrl("https://x.com/a?id=1")).not.toBe(canonicalUrl("https://x.com/a?id=2"));
  });
});

describe("dedupeResults", () => {
  it("removes same-URL duplicates that differ only by fragment/slash", () => {
    const out = dedupeResults([
      { title: "A", url: "https://x.com/p", snippet: "" },
      { title: "A dup", url: "https://x.com/p/#section", snippet: "" },
      { title: "B", url: "https://y.com/q", snippet: "" },
    ]);
    expect(out.map(r => r.title)).toEqual(["A", "B"]);
  });
});

describe("web_search execute", () => {
  beforeEach(() => {
    delete process.env.BRAVE_API_KEY;
  });

  it("falls back to DDG when Brave errors", async () => {
    process.env.BRAVE_API_KEY = "test-key";
    fetchStub.fn = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("brave.com")) throw new Error("brave 429");
      return new Response(ddgHtml([{ url: "https://fallback.com/a", title: "Fallback", snippet: "via ddg" }]), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const res = await webSearchTool.execute({ query: "anything" });
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("https://fallback.com/a");
    expect(res.content).toContain("Fallback");
    // Results are external content, fenced like a fetched page.
    expect(res.content).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT/);
    expect(res.content).toContain('source: web_search');
  });

  it("fans out multiple queries and dedupes overlapping URLs", async () => {
    fetchStub.fn = vi.fn(async (input: unknown) => {
      const url = String(input);
      // q1 and q2 both surface the shared URL; only q2 has the unique one.
      const shared = { url: "https://shared.com/x", title: "Shared", snippet: "s" };
      const body = url.includes("q2")
        ? ddgHtml([shared, { url: "https://only2.com/y", title: "Only2", snippet: "u" }])
        : ddgHtml([shared]);
      return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
    });

    const res = await webSearchTool.execute({ query: "q1", queries: ["q1", "q2"], max_results: 10 });
    expect(res.isError).toBeFalsy();
    const sharedCount = (res.content.match(/shared\.com/g) || []).length;
    expect(sharedCount).toBe(1);
    expect(res.content).toContain("only2.com");
  });

  it("accepts queries without a redundant query field", async () => {
    const schema = webSearchTool.parameters as {
      properties: Record<string, { type?: string; enum?: unknown[] }>;
      required: string[];
    };
    expect(collectArgViolations({ queries: ["q1", "q2"] }, schema)).toEqual([]);

    fetchStub.fn = vi.fn(async (input: unknown) => {
      const query = new URL(String(input)).searchParams.get("q");
      return new Response(ddgHtml([{ url: `https://${query}.example/result`, title: String(query), snippet: "ok" }]), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const res = await webSearchTool.execute({ queries: ["q1", "q2"] });
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("q1.example");
    expect(res.content).toContain("q2.example");
  });

  it("rejects empty input at runtime", async () => {
    const res = await webSearchTool.execute({});
    expect(res.isError).toBe(true);
    expect(res.content).toContain("query or queries is required");
  });

  it("a provider off the strict-mode allowlist is a blocked result naming the host to allow", async () => {
    fetchStub.fn = vi.fn(async (url: string) => {
      throw new EgressRedirectBlocked(url, "Blocked: html.duckduckgo.com is not on the web access allowlist (strict mode).", { kind: "allow-host", host: "html.duckduckgo.com" });
    });
    const res = await webSearchTool.execute({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.status).toBe("blocked");
    expect(res.metadata).toMatchObject({ layer: "security", clearable: "allow-host", host: "html.duckduckgo.com" });
    expect(res.content).toContain("not on the web access allowlist");
  });

  // 2026-12-02: DuckDuckGo served its bot check for every query, the tool
  // reported "No results found." as a success, and the model reworded six
  // searches that never ran before chasing the answer across other sites.
  it("a DuckDuckGo bot check is search unavailable, not a search that found nothing", async () => {
    fetchStub.fn = vi.fn(async () => new Response(
      `<html><body><form id="challenge-form">Unfortunately, bots use DuckDuckGo too. Please complete the following challenge.</form></body></html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    ));
    const res = await webSearchTool.execute({ queries: ["Kanye lyrics", "Camp Lo Luchini"] });
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/^Search unavailable: DuckDuckGo sent a page with no results/);
    expect(res.content).not.toContain("No results found");
  });

  it("DuckDuckGo's own no-results page is still an empty search, not an outage", async () => {
    fetchStub.fn = vi.fn(async () => new Response(
      `<html><body><div class="no-results">No results.</div></body></html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    ));
    const res = await webSearchTool.execute({ query: "zzqqxxnothing" });
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("No results found.");
  });

  it("a DuckDuckGo error status is search unavailable", async () => {
    fetchStub.fn = vi.fn(async () => new Response("rate limited", { status: 403 }));
    const res = await webSearchTool.execute({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toContain("Search unavailable: DuckDuckGo answered HTTP 403");
  });

  // The guidance rides the tool's own description, which every model reads
  // when it weighs a search and which sits outside the shed-able prompt budget.
  it("tells every model to search only for facts it lacks, in both descriptions", () => {
    for (const text of [webSearchTool.description, webSearchTool.compactDescription!]) {
      expect(text).toMatch(/fact you lack/);
      expect(text).toMatch(/not to explain text you were given|explaining pasted lyrics, code or a document needs no search/);
    }
    expect(webSearchTool.description).toMatch(/don't reword the same search/);
  });

  it("errors only when every query fails", async () => {
    fetchStub.fn = vi.fn(async () => {
      throw new Error("network down");
    });
    const res = await webSearchTool.execute({ query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toContain("network down");
  });
});
