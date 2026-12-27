import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { imageSearchTool } from "./image-search-tool.js";

// The tool reaches the providers through the hardened fetch (web-egress.ts);
// the tests stand in for that module and answer through `fetchStub`.
const { fetchStub } = vi.hoisted(() => ({ fetchStub: { fn: null as null | ((url: string, init?: unknown) => Promise<Response>) } }));
vi.mock("./web-egress.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("./web-egress.js")>()), canonicalFetch: (url: string, init?: unknown) => fetchStub.fn!(url, init) }));
import { EgressRedirectBlocked } from "./web-egress.js";

afterEach(() => { fetchStub.fn = null; vi.restoreAllMocks(); });
beforeEach(() => { delete process.env.BRAVE_API_KEY; }); // force ddg → wikimedia chain

function res(body: { text?: string; json?: unknown }): Response {
  return {
    ok: true, status: 200, statusText: "OK",
    text: async () => body.text ?? "",
    json: async () => body.json ?? {},
  } as unknown as Response;
}

describe("image_search", () => {
  it("returns deduped direct image URLs from DuckDuckGo", async () => {
    fetchStub.fn = vi.fn(async (u: any) => {
      const url = String(u);
      if (url.includes("duckduckgo.com/i.js")) return res({ json: { results: [
        { image: "https://a.com/img1.png", title: "A", width: 800, height: 600, source: "a.com" },
        { image: "https://a.com/img1.png", title: "A dup", width: 800, height: 600, source: "a.com" },
        { image: "https://b.com/img2.jpg", title: "B", width: 1200, height: 800, source: "b.com" },
      ] } });
      if (url.includes("duckduckgo.com/")) return res({ text: '<script>vqd="4-12345"</script>' });
      return res({ json: {} });
    }) as any;

    const r = await imageSearchTool.execute({ query: "eiffel tower" });
    expect(r.isError).toBeFalsy();
    expect(r.metadata?.provider).toBe("ddg");
    expect(r.metadata?.count).toBe(2); // dup collapsed
    expect(r.content).toContain("https://a.com/img1.png");
    expect(r.content).toContain("https://b.com/img2.jpg");
    expect(r.content).toContain("1200×800");
  });

  it("falls through to Wikimedia when DuckDuckGo yields nothing", async () => {
    fetchStub.fn = vi.fn(async (u: any) => {
      const url = String(u);
      if (url.includes("commons.wikimedia.org")) return res({ json: { query: { pages: {
        "1": { title: "File:Tower.jpg", imageinfo: [{ url: "https://upload/tower.jpg", width: 1000, height: 1500, mime: "image/jpeg" }] },
        "2": { title: "File:Doc.pdf", imageinfo: [{ url: "https://upload/doc.pdf", width: 0, height: 0, mime: "application/pdf" }] }, // filtered
      } } } });
      if (url.includes("duckduckgo.com/")) return res({ text: "<html>no token here</html>" });
      return res({ json: {} });
    }) as any;

    const r = await imageSearchTool.execute({ query: "tower" });
    expect(r.metadata?.provider).toBe("wikimedia");
    expect(r.content).toContain("https://upload/tower.jpg");
    expect(r.content).not.toContain("doc.pdf"); // non-raster filtered out
  });

  it("rejects an empty query without fetching", async () => {
    const spy = vi.fn();
    fetchStub.fn = spy as any;
    const r = await imageSearchTool.execute({ query: "  " });
    expect(r.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it("surfaces an error when every provider fails", async () => {
    fetchStub.fn = vi.fn(async () => { throw new Error("network down"); }) as any;
    const r = await imageSearchTool.execute({ query: "x" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("network down");
  });

  it("every provider off the strict-mode allowlist → a blocked result naming the first host to allow", async () => {
    fetchStub.fn = vi.fn(async (url: string) => {
      const host = new URL(url).hostname;
      throw new EgressRedirectBlocked(url, `Blocked: ${host} is not on the web access allowlist (strict mode).`, { kind: "allow-host", host });
    });
    const res = await imageSearchTool.execute({ query: "office" });
    expect(res.status).toBe("blocked");
    expect(res.metadata).toMatchObject({ clearable: "allow-host", host: "duckduckgo.com" });
  });

  it("results are fenced as external content", async () => {
    fetchStub.fn = vi.fn(async (url: string) => {
      if (url.includes("duckduckgo.com/i.js")) return res({ json: { results: [{ image: "https://img.example/a.jpg", title: "A", width: 10, height: 10 }] } });
      if (url.includes("duckduckgo.com/")) return res({ text: '<script>vqd="4-12345"</script>' });
      return res({ json: {} });
    }) as any;
    const out = await imageSearchTool.execute({ query: "office" });
    expect(out.content).toMatch(/<<<EXTERNAL_UNTRUSTED_CONTENT/);
    expect(out.content).toContain('source: image_search');
  });

  // The same bot check web_search met on 2026-12-02, at either of image
  // search's two DuckDuckGo steps. Wikimedia answers and has nothing.
  const BOT_CHECK = `<html><body><form id="challenge-form">Unfortunately, bots use DuckDuckGo too. Please complete the following challenge.</form></body></html>`;
  const TOKEN_PAGE = `<script>vqd="4-12345"</script>`;
  const duckDuckGoAnswers = (tokenPage: () => Response, results: () => Response) => {
    fetchStub.fn = vi.fn(async (url: string) => {
      if (url.includes("duckduckgo.com/i.js")) return results();
      return url.includes("duckduckgo.com/") ? tokenPage() : Response.json({});
    });
  };

  it.each([
    ["a challenge page instead of the token page", () => new Response(BOT_CHECK), () => Response.json({ results: [] })],
    ["a challenge page instead of the results", () => new Response(TOKEN_PAGE), () => new Response(BOT_CHECK)],
    ["JSON with no results list", () => new Response(TOKEN_PAGE), () => Response.json({})],
  ])("a DuckDuckGo bot check is a search that did not run, not one that found nothing: %s", async (_shape, tokenPage, results) => {
    duckDuckGoAnswers(tokenPage, results);
    const out = await imageSearchTool.execute({ query: "office" });
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/^Image search failed: DuckDuckGo sent a page with no results.*so the search did not run/);
    expect(out.content).not.toContain("No images found");
  });

  it.each([
    ["token", () => new Response("rate limited", { status: 403 }), () => Response.json({ results: [] })],
    ["results", () => new Response(TOKEN_PAGE), () => Response.json({ results: [] }, { status: 403 })],
  ])("a DuckDuckGo error status at the %s step is a failed search", async (_step, tokenPage, results) => {
    duckDuckGoAnswers(tokenPage, results);
    const out = await imageSearchTool.execute({ query: "office" });
    expect(out.isError).toBe(true);
    expect(out.content).toContain("DuckDuckGo answered HTTP 403");
  });

  it("DuckDuckGo's own empty results list is still a search that found nothing", async () => {
    duckDuckGoAnswers(() => new Response(TOKEN_PAGE), () => Response.json({ results: [] }));
    const out = await imageSearchTool.execute({ query: "zzqqxxnothing" });
    expect(out.isError).toBe(false);
    expect(out.content).toBe("No images found.");
  });

  it("a results body that never arrives keeps its own error, not the bot check's", async () => {
    const stalled = () => new Response(new ReadableStream({ start: (c) => c.error(new Error("body timed out")) }));
    duckDuckGoAnswers(() => new Response(TOKEN_PAGE), stalled);
    const out = await imageSearchTool.execute({ query: "office" });
    expect(out.content).toBe("Image search failed: body timed out");
  });
});
