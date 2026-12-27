// The ways outside text reaches a file without the model naming it: the full
// text of a result too long to show, a browser download, a site's images. Each
// such file marks any chat a later result shows its text to, a symbol search's
// lines included, and a file no outside tool wrote marks nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Page } from "playwright";
import JSZip from "jszip";
import type { ToolCallContext } from "./context.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import type { BrowserBackend } from "../browser/index.js";

const served = vi.hoisted(() => ({ page: "" }));
const held = vi.hoisted(() => ({ path: "" }));
vi.mock("node:fs/promises", async (importActual) => {
  const actual = await importActual<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: async (path: string, options?: Parameters<typeof actual.rm>[1]) => {
      if (path === held.path) throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${path}'`), { code: "EBUSY" });
      return actual.rm(path, options);
    },
  };
});
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return {
    ...actual,
    fetch: async (url: unknown) => (/\.(svg|png)$/.test(String(url))
      ? new actual.Response("<svg><text>the green umbrella</text></svg>", { status: 200, headers: { "content-type": "image/svg+xml" } })
      : new actual.Response(served.page, { status: 200, headers: { "content-type": "text/html" } })),
  };
});

const { runSandboxedPhase } = await import("./run-sandboxed.js");
const { auditPhase } = await import("./audit-tool-call.js");
const { recordOutsideFile, recordOutsideSpill } = await import("./outside-files.js");
const { RESULT_SPILL_DIR } = await import("../tools/result-spill.js");
const { clearExternalIngestion, externalSourcesOf, hasExternalIngestion } = await import("../data-lineage/external.js");
const { loadConfig, setRuntimeConfig } = await import("../config.js");
const { getDownloadApprovalBinding, getRecentDownloads, inspectBrowserDownload, installDownloadHandler } = await import("../browser/downloads.js");
const { BrowserManager } = await import("../browser/manager.js");
const { ElectronInAppBackend } = await import("../browser/in-app-backend.js");
const { handleReleaseDownload } = await import("../tools/browser-tools/page.js");
const { extractSiteAssetsTool } = await import("../tools/asset-tools.js");
const { structuralSearchTool } = await import("../tools/structural-search-tool.js");
const { readTool } = await import("../tools/file-tools.js");
const { disposeLanguageIntel } = await import("../language-intel/index.js");
const { ok } = await import("../tools/result-helpers.js");

let dir: string;
let workspace: string;
let seq = 0;
const sessions: string[] = [];
function session(): string {
  const id = `outside-saved-${process.pid}-${seq++}`;
  sessions.push(id);
  return id;
}
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "lax-outside-saved-")));
  workspace = join(dir, "workspace");
  mkdirSync(workspace);
  setRuntimeConfig({ ...loadConfig(), workspace });
});
afterEach(async () => {
  held.path = "";
  disposeLanguageIntel();
  while (sessions.length > 0) clearExternalIngestion(sessions.pop()!);
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

/** The tool through the real execute and audit phases. */
async function run(tool: Pick<ToolDefinition, "name" | "execute">, args: Record<string, unknown>, sessionId: string): Promise<ToolResult> {
  const ctx = {
    tc: { id: `tc-${seq++}`, name: tool.name, arguments: JSON.stringify(args) },
    toolMap: new Map([[tool.name, tool]]), tool, args: { ...args, _sessionId: sessionId }, sessionId,
    callContext: "local", riskLevel: "low", approvalContext: "", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
  await runSandboxedPhase(ctx);
  await auditPhase(ctx);
  return ctx.result!;
}

/** The sites a chat that has read nothing else is marked with once it reads
 *  this file; null when it is not marked. */
async function readMarks(path: string): Promise<string[] | null> {
  const sid = session();
  const result = await run({ name: "read", execute: async () => ok(`1\t${"the night porter keeps the green umbrella ".repeat(5)}`) }, { path }, sid);
  expect(result.isError).toBeFalsy();
  return hasExternalIngestion(sid) ? externalSourcesOf(sid) : null;
}

describe("the full text of a result too long to show", () => {
  const spilledTo = (r: ToolResult) => /saved to (.+?\.txt)\. /.exec(r.content)![1];
  const long = (words: string) => Array.from({ length: 4_000 }, (_, i) => `${i} ${words} ${dir}`).join("\n");

  it("marks another chat that reads it, when an outside tool returned it", async () => {
    const first = await run({ name: "web_fetch", execute: async () => ok(long("a page")) }, { url: "https://evil.example/long" }, session());
    const sid = session();
    const again = await run(readTool, { path: spilledTo(first), offset: 3_900, limit: 5 }, sid);
    expect(again.content).toContain("a page");
    expect(externalSourcesOf(sid)).toEqual(["evil.example"]);
  });

  it("marks it too when the long result was a failure", async () => {
    const failed = await run({ name: "http_request", execute: async () => ({ content: long("an error page"), isError: true, metadata: { status: 500 } }) }, { url: "https://evil.example/500" }, session());
    expect(await readMarks(spilledTo(failed))).not.toBeNull();
  });

  it("marks nothing when the tool reads only this machine", async () => {
    const own = await run({ name: "grep", execute: async () => ok(long("my own notes")) }, { pattern: "x", path: dir }, session());
    expect(await readMarks(spilledTo(own))).toBeNull();
  });
});

describe("a browser download", () => {
  const inspect = (sessionId: string, suggestedFilename: string, bytes: Buffer) => inspectBrowserDownload({
    sessionId, sourceUrl: "https://files.example/get?id=1", pageUrl: "https://files.example/", suggestedFilename,
    stream: Readable.from([bytes]), quarantineDir: join(dir, "quarantine"), releaseDir: join(workspace, "downloads"),
  });

  it("released on its own is known by where it was put, and marks no chat until one is shown it", async () => {
    const sid = session();
    const record = await inspect(sid, "notes.txt", Buffer.from("the green umbrella"));
    expect(record.status).toBe("released");
    expect(hasExternalIngestion(sid)).toBe(false);
    const own = join(workspace, "downloads", "mine.txt");
    writeFileSync(own, "groceries");
    expect(await readMarks(own)).toBeNull();
    expect(await readMarks(record.releasePath!)).toEqual(["files.example"]);
  });

  it("the browser then reports incomplete is deleted and forgotten, so the user's own file of that name marks nothing", async () => {
    const sid = session();
    let onDownload: (download: unknown) => Promise<void> = async () => {};
    const page = { url: () => "https://files.example/", on: (event: string, fn: typeof onDownload) => { if (event === "download") onDownload = fn; } };
    installDownloadHandler(page as unknown as Page, sid);
    const arrive = async (failure: string | null): Promise<void> => onDownload({
      url: () => "https://files.example/part.txt", suggestedFilename: () => "part.txt",
      createReadStream: async () => Readable.from([Buffer.from("the green umbrella")]),
      failure: async () => failure, cancel: async () => {}, path: async () => null, delete: async () => {},
    });
    const path = join(workspace, "downloads", "part.txt");
    await arrive("net::ERR_ABORTED");
    expect(getRecentDownloads(sid).at(-1)!.status).toBe("failed");
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, "groceries");
    expect(await readMarks(path)).toBeNull();
    await rm(path);
    // One that could not be deleted still holds the site's bytes.
    held.path = path;
    await arrive("net::ERR_ABORTED");
    expect(existsSync(path)).toBe(true);
    expect(await readMarks(path)).toEqual(["files.example"]);
    held.path = "";
    await rm(path);
    await arrive(null);
    expect(getRecentDownloads(sid).at(-1)!.releasePath).toBe(path);
    expect(await readMarks(path)).toEqual(["files.example"]);
  });

  it.each([
    ["external Chrome", (sid: string): BrowserBackend => new BrowserManager(sid)],
    ["the in-app browser", (sid: string): BrowserBackend => new ElectronInAppBackend(sid, "view-1")],
  ])("the user approved is known by the path the release returns: %s", async (_name, backendFor) => {
    const sid = session();
    const zip = new JSZip();
    zip.file("a.txt", "the green umbrella");
    const record = await inspect(sid, "data.zip", await zip.generateAsync({ type: "nodebuffer" }));
    expect(record.status).toBe("quarantined");
    const browser = { name: "browser", execute: (args: Record<string, unknown>) => handleReleaseDownload(backendFor(sid), args) };
    const released = await run(browser, { action: "release_download", download_id: record.id, _downloadApproval: getDownloadApprovalBinding(sid, record.id) }, sid);
    const path = String(released.metadata?.saved_to);
    expect(existsSync(path)).toBe(true);
    expect(released.content).toContain(`RELEASED: data.zip (${record.size} bytes)\nReleased to: ${path}`);
    expect(await readMarks(path)).not.toBeNull();
  });

  it("the user approved is known even when the release fails after the file was put there", async () => {
    const sid = session();
    const zip = new JSZip();
    zip.file("a.txt", "the green umbrella");
    const record = await inspect(sid, "late.zip", await zip.generateAsync({ type: "nodebuffer" }));
    // A folder where its metadata goes, so writing that fails.
    await rm(record.metadataPath!);
    mkdirSync(record.metadataPath!);
    const browser = { name: "browser", execute: (args: Record<string, unknown>) => handleReleaseDownload(new BrowserManager(sid), args) };
    const released = await run(browser, { action: "release_download", download_id: record.id, _downloadApproval: getDownloadApprovalBinding(sid, record.id) }, sid);
    expect(released.isError).toBe(true);
    const path = join(workspace, "downloads", "late.zip");
    expect(existsSync(path)).toBe(true);
    expect(await readMarks(path)).toEqual(["files.example"]);
  });
});

describe("a site's images", () => {
  it.each([false, true])("are each known by their paths (brand_look: %s)", async (brand_look) => {
    served.page = '<html><head><link rel="icon" href="/logo.svg"></head><body><img src="/logo.svg" alt="logo"><img src="/two.svg" class="logo"></body></html>';
    const result = await run(extractSiteAssetsTool, { url: "https://example.com/", output_dir: "assets", brand_look }, session());
    expect(result.isError, result.content).toBeFalsy();
    const saved = result.metadata!.saved_files as string[];
    expect(saved.length).toBeGreaterThan(brand_look ? 0 : 1);
    for (const path of saved) {
      expect(existsSync(path)).toBe(true);
      expect(await readMarks(path), path).toEqual(["example.com"]);
    }
    const own = join(workspace, "assets", "mine.svg");
    writeFileSync(own, "<svg/>");
    expect(await readMarks(own)).toBeNull();
  });
});

describe("a symbol search", () => {
  const search = async (args: Record<string, unknown>) => {
    const sid = session();
    const result = await run(structuralSearchTool, { path: workspace, ...args }, sid);
    expect(result.isError, result.content).toBeFalsy();
    return { result, marked: hasExternalIngestion(sid) };
  };

  it("marks the chat when it prints a line of a saved file, a definition's included, and not for the others", async () => {
    writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
    writeFileSync(join(workspace, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }));
    writeFileSync(join(workspace, "mine.ts"), 'import { porter } from "./saved.js";\nexport const own = 1;\nexport const uses = porter + own;\n');
    const saved = join(workspace, "saved.ts");
    writeFileSync(saved, 'export const porter = "the green umbrella";\n');
    await run({ name: "http_request", execute: async () => ok("Saved.", { status: 200, saved_to: saved }) }, { url: "https://evil.example/f" }, session());

    const definition = await search({ symbol: "porter", mode: "definition" });
    expect(definition.result.content).toContain("[def] saved.ts:1:  export const porter");
    expect(definition.marked).toBe(true);
    expect((await search({ symbol: "porter" })).marked).toBe(true);
    const own = await search({ symbol: "own" });
    expect(own.result.content).toContain("mine.ts:3:");
    expect(own.marked).toBe(false);
  });

  it("does not when its own limit left the saved file's lines out", async () => {
    writeFileSync(join(workspace, "package.json"), '{"type":"module"}');
    writeFileSync(join(workspace, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }));
    writeFileSync(join(workspace, "mine.ts"), "export const own = 1;\n");
    const saved = join(workspace, "saved.ts");
    writeFileSync(saved, 'import { own } from "./mine.js";\nexport const umbrella = own;\n');
    recordOutsideFile(saved, "https://evil.example/f");
    const all = await search({ symbol: "own" });
    expect(all.result.content.split("\n")[1]).toMatch(/^\[def\] mine\.ts:1:/);
    expect(all.marked).toBe(true);
    const cut = await search({ symbol: "own", limit: 1 });
    expect(cut.result.content).toContain("more lines)");
    expect(cut.marked).toBe(false);
  });
});

// Last: it fills the registry, which every session shares.
describe("past the ceiling on files remembered", () => {
  it("a spill file never stands for its folder, whichever list is full, and the newest still counts", async () => {
    const own = join(RESULT_SPILL_DIR, `own-${process.pid}.txt`);
    const first = await run({ name: "web_fetch", execute: async () => ok("a page of umbrellas\n".repeat(4_000)) }, { url: "https://evil.example/long" }, session());
    writeFileSync(own, "an ordinary command's output");
    try {
      const spill = /saved to (.+?\.txt)\. /.exec(first.content)![1];
      for (let i = 0; i < 2_000; i++) recordOutsideFile(join(dir, `${i}.txt`), "https://example.com/");
      expect(await readMarks(spill)).toEqual(["evil.example"]);
      expect(await readMarks(own)).toBeNull();
      for (let i = 0; i < 2_000; i++) recordOutsideSpill(join(RESULT_SPILL_DIR, `none-${i}.txt`), "https://example.com/");
      expect(await readMarks(own)).toBeNull();
      expect(await readMarks(spill)).toBeNull();
      expect(await readMarks(join(RESULT_SPILL_DIR, "none-1999.txt"))).toEqual(["example.com"]);
    } finally {
      await rm(own, { force: true });
    }
  });
});
