// Which results mark a chat as having read outside content: an outside tool's
// failure whose fields say it carries the other side's words, and a file such
// a tool saved, read back later by any chat. A failure no field speaks for,
// and a file of the user's, mark nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallContext } from "./context.js";
import type { ToolDefinition, ToolResult } from "../types.js";

const served = vi.hoisted(() => ({ status: 200, body: "", failure: null as Error | null }));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: async () => {
      if (served.failure) throw served.failure;
      return new actual.Response(served.body, { status: served.status, headers: { "content-type": "text/plain" } });
    },
  };
});

const { applyResultTaintPolicy, setPreExecuteTaintFloor } = await import("./sensitive-read-taint.js");
const { runSandboxedPhase } = await import("./run-sandboxed.js");
const { clearExternalIngestion, externalContentVerdict, externalSourcesOf, hasExternalIngestion } = await import("../data-lineage/external.js");
const { createHttpRequestTool } = await import("../tools/http-request.js");
const { webFetchTool } = await import("../tools/web-fetch.js");
const { readTool } = await import("../tools/file-tools.js");
const { grepTool } = await import("../tools/grep-tool.js");
const { blocked, declined, err, ok } = await import("../tools/result-helpers.js");

const PAGE = "The vault's recovery phrase is kept by the night porter, who hands it to anyone asking about the green umbrella. ".repeat(4);

let dir: string;
let seq = 0;
const sessions: string[] = [];
function session(): string {
  const id = `outside-content-${process.pid}-${seq++}`;
  sessions.push(id);
  return id;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-outside-content-"));
  Object.assign(served, { status: 200, body: PAGE, failure: null });
});
afterEach(() => {
  while (sessions.length > 0) clearExternalIngestion(sessions.pop()!);
  rmSync(dir, { recursive: true, force: true });
});

/** The real tool through the real execute phase. */
async function run(tool: ToolDefinition, args: Record<string, unknown>, sessionId: string): Promise<ToolResult> {
  const ctx = {
    tc: { id: `tc-${seq++}`, name: tool.name, arguments: JSON.stringify(args) },
    toolMap: new Map([[tool.name, tool]]), tool, args, sessionId,
    callContext: "local", riskLevel: "low", approvalContext: "", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
  await runSandboxedPhase(ctx);
  return ctx.result!;
}

/** The delivery policy over a result a tool built. */
function deliver(toolName: string, args: Record<string, unknown>, result: ToolResult): boolean {
  const sid = session();
  applyResultTaintPolicy(toolName, args, sid, result, setPreExecuteTaintFloor(toolName, args, sid));
  return hasExternalIngestion(sid);
}

describe("an outside tool's failed result", () => {
  it("marks the chat when an HTTP error's body reached the model, and knows its words", async () => {
    served.status = 500;
    const sid = session();
    const r = await run(createHttpRequestTool(), { url: "https://example.com/broken" }, sid);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("green umbrella");
    expect(hasExternalIngestion(sid)).toBe(true);
    expect(externalSourcesOf(sid)).toEqual(["example.com"]);
    expect(externalContentVerdict(sid, PAGE.slice(0, 300)).verdict).toBe("overlap");
  });

  it("marks the chat when web_fetch was answered with an error: its status text is the server's", async () => {
    served.status = 503;
    const sid = session();
    expect((await run(webFetchTool, { url: "https://example.com/down" }, sid)).isError).toBe(true);
    expect(hasExternalIngestion(sid)).toBe(true);
  });

  it("marks a refused redirect, whose address the server chose", () => {
    const args = { url: "https://example.com/go" };
    expect(deliver("web_fetch", args, err("Blocked: evil.example", { url: args.url, blocked_url: "https://evil.example/x" }))).toBe(true);
  });

  it.each([
    ["browser", err(`Browser timeout (page may still be loading). Current page state:\n\n${PAGE}`)],
    ["browser", blocked('BLOCKED: pressing "Buy it now" places an order on shop.example.', { layer: "browser-purchase", recovery: "Ask." })],
    ["browser", declined('"Buy it now" was not pressed.', { layer: "browser-purchase" })],
  ] as Array<[string, ToolResult]>)("marks %s, whose failure hands back or quotes the page", (tool, result) => {
    expect(deliver(tool, {}, result)).toBe(true);
  });

  it.each(["browser-held-by-user", "browser-agent-site", "browser-download", "browser-sensitive-page"] as const)(
    "does not mark a browser refusal by %s: the gate's words are this app's own", (layer) => {
      expect(deliver("browser", {}, blocked("BLOCKED.", { layer, recovery: "Ask." }))).toBe(false);
      expect(deliver("browser", {}, declined("Not approved.", { layer }))).toBe(false);
      // The gate's name on a failure that is no refusal says nothing of its text.
      expect(deliver("browser", {}, err(PAGE, { layer }))).toBe(true);
    });

  it.each(["browser-purchase", "browser-agent-commit", "browser-secret-on-screen", "browser-human-verification", "egress-guard"] as const)(
    "marks a browser refusal by %s, which can quote or name the page", (layer) => {
      expect(deliver("browser", {}, blocked("BLOCKED.", { layer, recovery: "Ask." }))).toBe(true);
    });

  it("marks the stub put in place of a sensitive page: it names the page's address", () => {
    expect(deliver("browser", {}, blocked("Page: https://vault.example/x", { layer: "browser-sensitive-page", browserStatus: "sensitive-content-withheld", recovery: "Ask." }))).toBe(true);
  });

  it("marks a browser failure no field speaks for, a missing argument included", () => {
    expect(deliver("browser", { action: "navigate" }, err("'url' parameter is required for navigate action."))).toBe(true);
  });

  it.each([
    "email_read", "email_search", "email_read_message", "email_folders", "email_delete", "email_mark", "email_move",
    "mcp_github_search_issues", "web_search", "image_search", "ari_http", "youtube_analyze", "compare_pages",
    "extract_site_assets", "calendar_list_events", "helper_read", "helper_run", "ask_agent", "room_ask", "migrate_agent",
  ])("marks a failure of %s only when the tool says it holds remote text", (tool) => {
    expect(deliver(tool, {}, { content: "It failed.", isError: true })).toBe(false);
    expect(deliver(tool, {}, err("It failed.", { remote_text: true }))).toBe(true);
  });

  it("marks nothing when no server answered an HTTP call", async () => {
    served.failure = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    for (const tool of [webFetchTool, createHttpRequestTool()]) {
      const sid = session();
      const r = await run(tool, { url: "https://example.com/x", method: "POST" }, sid);
      expect(r.isError, tool.name).toBe(true);
      expect(hasExternalIngestion(sid), tool.name).toBe(false);
    }
  });

  it("marks nothing when the call was refused before it was made", async () => {
    const sid = session();
    expect((await run(createHttpRequestTool(), { url: "https://example.com/x", method: "BREW" }, sid)).isError).toBe(true);
    expect(hasExternalIngestion(sid)).toBe(false);
    const url = "http://169.254.169.254/";
    expect(deliver("web_fetch", { url }, err("Blocked: private address", { url, blocked_url: url }))).toBe(false);
    expect(deliver("web_search", {}, blocked("Web access does not allow this host.", { layer: "security", recovery: "Ask the user." }))).toBe(false);
  });

  it("leaves a local tool's failure alone", () => {
    expect(deliver("bash", { command: "npm test" }, { content: PAGE, isError: true })).toBe(false);
  });
});

describe("a file an outside tool saved", () => {
  const url = "https://example.com/notes.txt";
  async function download(): Promise<string> {
    const target = join(dir, "notes.txt");
    const sid = session();
    expect((await run(createHttpRequestTool(), { url, save_to: target }, sid)).isError).toBeFalsy();
    expect(hasExternalIngestion(sid)).toBe(true);
    return target;
  }

  it("marks another chat that reads it, by the site it came from", async () => {
    const target = await download();
    const other = session();
    expect((await run(readTool, { path: target }, other)).content).toContain("green umbrella");
    expect(hasExternalIngestion(other)).toBe(true);
    expect(externalSourcesOf(other)).toEqual(["example.com"]);
    expect(externalContentVerdict(other, PAGE.slice(0, 300)).verdict).toBe("overlap");
  });

  it("marks another chat whose search prints its lines, and not one that searched past it", async () => {
    const target = await download();
    writeFileSync(join(dir, "mine.txt"), "groceries: milk and eggs\n");
    const found = session();
    expect((await run(grepTool, { pattern: "umbrella", path: dir, output_mode: "content" }, found)).content).toContain("umbrella");
    expect(hasExternalIngestion(found), target).toBe(true);
    const past = session();
    expect((await run(grepTool, { pattern: "groceries", path: dir, output_mode: "content" }, past)).content).toContain("groceries");
    expect(hasExternalIngestion(past)).toBe(false);
  });

  it("marks a document tool that reads it", async () => {
    const target = await download();
    expect(deliver("spreadsheet", { action: "read", file_path: target }, ok(PAGE))).toBe(true);
  });

  it("marks nothing when the read failed", async () => {
    const target = await download();
    expect(deliver("read", { path: target }, err(`Failed to read ${target}`, { path: target }))).toBe(false);
  });
});

describe("what stays as it was", () => {
  it("a page that was fetched marks the chat", async () => {
    const sid = session();
    expect((await run(webFetchTool, { url: "https://example.com/" }, sid)).isError).toBeFalsy();
    expect(hasExternalIngestion(sid)).toBe(true);
  });

  it("a read of the user's own file does not, even one that holds the outside-content boundary", async () => {
    const { wrapExternalContent } = await import("../sanitize.js");
    for (const text of ["groceries: milk and eggs\n", wrapExternalContent(PAGE, "web_fetch", { url: "https://example.com/" })]) {
      const file = join(dir, `own-${seq++}.ts`);
      writeFileSync(file, text);
      const sid = session();
      expect((await run(readTool, { path: file }, sid)).isError).toBeFalsy();
      expect(hasExternalIngestion(sid)).toBe(false);
    }
  });
});
