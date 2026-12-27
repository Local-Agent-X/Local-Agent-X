// A failed search or page comparison marks the chat as having read outside
// content exactly when the other side's words are in the failure. The tools
// run through the real execute phase and the real guarded fetch, over a
// stand-in network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCallContext } from "../tool-execution/context.js";
import type { ToolDefinition, ToolResult } from "../types.js";

const net = vi.hoisted(() => ({ answer: null as null | ((url: string) => { status?: number; statusText?: string; body?: string; location?: string }) }));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: async (url: string) => {
      const { status = 200, statusText = "", body = "", location } = net.answer!(String(url));
      return new actual.Response(body, { status, statusText, headers: location ? { location } : {} });
    },
  };
});

const { runSandboxedPhase } = await import("../tool-execution/run-sandboxed.js");
const { clearExternalIngestion, hasExternalIngestion } = await import("../data-lineage/external.js");
const { webSearchTool } = await import("./web-search-tool.js");
const { imageSearchTool } = await import("./image-search-tool.js");
const { comparePagesTool } = await import("./compare-pages.js");

let braveKey: string | undefined;
let seq = 0;
beforeEach(() => { braveKey = process.env.BRAVE_API_KEY; delete process.env.BRAVE_API_KEY; });
afterEach(() => { if (braveKey === undefined) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = braveKey; });

/** The failed call's result, and whether it marked the chat. */
async function failed(tool: ToolDefinition, args: Record<string, unknown>): Promise<{ text: string; marked: boolean }> {
  const sessionId = `web-remote-text-${process.pid}-${seq++}`;
  const ctx = {
    tc: { id: `tc-${seq}`, name: tool.name, arguments: JSON.stringify(args) },
    toolMap: new Map([[tool.name, tool]]), tool, args, sessionId,
    callContext: "local", riskLevel: "low", approvalContext: "", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
  await runSandboxedPhase(ctx);
  const result = ctx.result as ToolResult;
  expect(result.isError).toBe(true);
  const marked = hasExternalIngestion(sessionId);
  clearExternalIngestion(sessionId);
  return { text: result.content, marked };
}

const refused = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
const PRIVATE = "http://10.0.0.5/umbrella";
const PAGES = { a: "https://a.example/", b: "https://b.example/" };

describe.each([
  ["web_search", webSearchTool, { query: "umbrellas" }],
  ["image_search", imageSearchTool, { query: "umbrellas" }],
  ["compare_pages", comparePagesTool, PAGES],
] as Array<[string, ToolDefinition, Record<string, unknown>]>)("%s", (_name, tool, args) => {
  it("does not mark the chat when the connection was refused", async () => {
    net.answer = refused;
    expect(await failed(tool, args)).toMatchObject({ text: expect.stringContaining("fetch failed"), marked: false });
  });

  it("does not when an argument is missing", async () => {
    expect((await failed(tool, {})).marked).toBe(false);
  });

  it("marks it when the address refused is one it was redirected to", async () => {
    net.answer = () => ({ status: 302, location: PRIVATE });
    expect((await failed(tool, args)).marked).toBe(true);
  });
});

describe("a search provider's reply", () => {
  it("marks the chat when web_search quotes one that is not JSON, and not when it tells of another failure", async () => {
    process.env.BRAVE_API_KEY = "test-key";
    const brave = (url: string) => url.includes("brave.com");
    net.answer = (url) => ({ body: brave(url) ? "green umbrella" : '<div class="no-results">' });
    const { text, marked } = await failed(webSearchTool, { query: "x" });
    expect(text).toContain("green umb");
    expect(marked).toBe(true);

    net.answer = (url) => (brave(url) ? { body: "green umbrella" } : { status: 403 });
    expect(await failed(webSearchTool, { query: "x" })).toEqual({ text: expect.stringContaining("DuckDuckGo answered HTTP 403"), marked: false });
  });

  it("marks the chat when image_search quotes one that is not JSON", async () => {
    net.answer = (url) => (url.includes("wikimedia.org") ? { body: "green umbrella" } : { body: "" });
    const { text, marked } = await failed(imageSearchTool, { query: "x" });
    expect(text).toContain("green umb");
    expect(marked).toBe(true);
  });

  it.each(["", " \r\n\t"])("does not mark for one that is blank (%j): the parser has nothing of it to quote", async (blank) => {
    process.env.BRAVE_API_KEY = "test-key";
    net.answer = (url) => ({ body: url.includes("brave.com") ? blank : '<div class="no-results">' });
    expect(await failed(webSearchTool, { query: "x" })).toEqual({ text: expect.stringContaining("Unexpected end of JSON input"), marked: false });

    delete process.env.BRAVE_API_KEY;
    net.answer = () => ({ body: blank });
    expect(await failed(imageSearchTool, { query: "x" })).toEqual({ text: expect.stringContaining("Unexpected end of JSON input"), marked: false });
  });

  it("does not mark for DuckDuckGo's bot check, told in this app's words", async () => {
    net.answer = () => ({ body: "<html>Unfortunately, bots use DuckDuckGo too.</html>" });
    const { text, marked } = await failed(webSearchTool, { query: "x" });
    expect(text).toContain("sent a page with no results to read");
    expect(marked).toBe(false);
  });

  // Wikimedia answers and has nothing, so the failure told is DuckDuckGo's.
  const imagesFrom = (duckDuckGo: (url: string) => { status?: number; body?: string; location?: string }) => {
    net.answer = (url) => (url.includes("wikimedia.org") ? { body: "{}" } : duckDuckGo(url));
    return failed(imageSearchTool, { query: "x" });
  };
  const TOKEN_PAGE = { body: 'vqd="4-12345"' };

  it.each([
    ["token page", () => ({ body: "green umbrella" })],
    ["results", (url: string) => (url.includes("/i.js") ? { body: "green umbrella" } : TOKEN_PAGE)],
  ])("does not mark for a DuckDuckGo image %s that is not one: the failure is this app's words, not the page's", async (_step, answer) => {
    const { text, marked } = await imagesFrom(answer);
    expect(text).toContain("sent a page with no results to read");
    expect(text).not.toContain("green");
    expect(marked).toBe(false);
  });

  it.each([
    ["token page", () => ({ status: 302, location: PRIVATE })],
    ["results", (url: string) => (url.includes("/i.js") ? { status: 302, location: PRIVATE } : TOKEN_PAGE)],
  ])("marks the chat when DuckDuckGo's image %s redirects to a refused address", async (_step, answer) => {
    expect((await imagesFrom(answer)).marked).toBe(true);
  });
});

describe("compare_pages and a page's error status", () => {
  it.each(["a", "b"] as const)("marks the chat for page %s's status text", async (side) => {
    net.answer = (url) => (url === PAGES[side] ? { status: 503, statusText: "Green Umbrella" } : { body: "<h1>Hi</h1>" });
    const { text, marked } = await failed(comparePagesTool, PAGES);
    expect(text).toBe(`Could not fetch ${side} (${PAGES[side]}): HTTP 503 Green Umbrella`);
    expect(marked).toBe(true);
  });

  it("does not for a status with no text", async () => {
    net.answer = () => ({ status: 503 });
    expect((await failed(comparePagesTool, PAGES)).marked).toBe(false);
  });
});
