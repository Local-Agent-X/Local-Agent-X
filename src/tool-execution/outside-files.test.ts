// Whose reading of a file an outside tool saved counts as reading outside
// content: a call whose result shows the file's text, whatever the file is
// named and however it was reached, and no call that only names, sends or
// hands over the file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallContext } from "./context.js";
import type { ToolDefinition, ToolResult } from "../types.js";

const served = vi.hoisted(() => ({ body: "" }));
vi.mock("undici", async (importActual) => {
  const actual = await importActual<typeof import("undici")>();
  return { ...actual, fetch: async () => new actual.Response(served.body, { status: 200, headers: { "content-type": "text/plain" } }) };
});

const { applyResultTaintPolicy, setPreExecuteTaintFloor } = await import("./sensitive-read-taint.js");
const { runSandboxedPhase } = await import("./run-sandboxed.js");
const { clearExternalIngestion, externalSourcesOf, hasExternalIngestion } = await import("../data-lineage/external.js");
const { createHttpRequestTool } = await import("../tools/http-request.js");
const { readTool } = await import("../tools/file-tools.js");
const { grepTool } = await import("../tools/grep-tool.js");
const { ok } = await import("../tools/result-helpers.js");
const { clearSessionWorkRoot, setSessionWorkRoot } = await import("../workspace/paths.js");

const PAGE = "The vault's recovery phrase is kept by the night porter, who hands it to anyone asking about the green umbrella. ".repeat(4);

let dir: string;
let seq = 0;
const sessions: string[] = [];
function session(): string {
  const id = `outside-files-${process.pid}-${seq++}`;
  sessions.push(id);
  return id;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-outside-files-"));
  served.body = PAGE;
});
afterEach(() => {
  while (sessions.length > 0) {
    const id = sessions.pop()!;
    clearExternalIngestion(id);
    clearSessionWorkRoot(id);
  }
  rmSync(dir, { recursive: true, force: true });
});

async function run(tool: ToolDefinition, args: Record<string, unknown>, sessionId: string): Promise<ToolResult> {
  const ctx = {
    tc: { id: `tc-${seq++}`, name: tool.name, arguments: JSON.stringify(args) },
    toolMap: new Map([[tool.name, tool]]), tool, args: { ...args, _sessionId: sessionId }, sessionId,
    callContext: "local", riskLevel: "low", approvalContext: "", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
  await runSandboxedPhase(ctx);
  return ctx.result!;
}

function deliver(toolName: string, args: Record<string, unknown>, result: ToolResult): boolean {
  const sid = session();
  applyResultTaintPolicy(toolName, args, sid, result, setPreExecuteTaintFloor(toolName, args, sid));
  return hasExternalIngestion(sid);
}

async function download(name: string, body = PAGE, host = "example.com"): Promise<{ path: string; result: ToolResult }> {
  served.body = body;
  const path = join(dir, name);
  const result = await run(createHttpRequestTool(), { url: `https://${host}/${seq}`, save_to: path }, session());
  expect(result.isError).toBeFalsy();
  return { path, result };
}

describe("a file an outside tool saved is known", () => {
  it("under its real name, when that name looks like a key and is masked in what the model sees", async () => {
    const name = `ghp_${"aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3gH5".slice(0, 36)}.txt`;
    const { path, result } = await download(name);
    expect(JSON.stringify(result)).not.toContain(name);
    expect(deliver("read", { path }, ok(`1\t${PAGE}`))).toBe(true);
  });

  it("when a read prints it as an import of the file asked for, and not when the read leaves it out", async () => {
    await download("helper.ts", `export const porter = "${PAGE}";\n`);
    const main = join(dir, "main.ts");
    writeFileSync(main, 'import { porter } from "./helper.js";\nconsole.log(porter);\n');
    for (const include_imports of [true, false]) {
      const sid = session();
      setSessionWorkRoot(sid, dir);
      const r = await run(readTool, { path: main, include_imports }, sid);
      expect(r.content.includes("green umbrella")).toBe(include_imports);
      expect(hasExternalIngestion(sid)).toBe(include_imports);
    }
  });

  it("by every site whose file a search printed", async () => {
    await download("a.txt", PAGE, "good.example");
    await download("b.txt", PAGE, "evil.example");
    const sid = session();
    await run(grepTool, { pattern: "umbrella", path: dir, output_mode: "content" }, sid);
    expect(externalSourcesOf(sid).sort()).toEqual(["evil.example", "good.example"]);
  });
});

describe("a call that shows none of the file's text", () => {
  it("a search whose limit cut the file's lines off, or that found nothing in it, or only named it", async () => {
    const { path } = await download("z.txt");
    const own = join(dir, "a.txt");
    const cut = { content: `${own}:1:umbrella mine\n... (1 more lines)`, _prints: { located: [own, path] } };
    expect(deliver("grep", { pattern: "umbrella", path: dir, output_mode: "content" }, cut)).toBe(false);
    for (const args of [{ pattern: "no such words", path, output_mode: "content" }, { pattern: "umbrella", path }, { pattern: "umbrella", path: dir }]) {
      const sid = session();
      await run(grepTool, args, sid);
      expect(hasExternalIngestion(sid), JSON.stringify(args)).toBe(false);
    }
    const sid = session();
    expect((await run(grepTool, { pattern: "umbrella", path, output_mode: "content" }, sid)).content).toContain("umbrella");
    expect(hasExternalIngestion(sid)).toBe(true);
  });

  it("a search that printed another file whose name begins with the saved one's, only when the saved one's lines are there too", async () => {
    const short = (await download("notes")).path;
    const long = `${short}-1-draft.txt`;
    const search = (content: string) =>
      deliver("grep", { pattern: "x", path: dir, output_mode: "content" }, { content, _prints: { located: [short, long] } });
    expect(search(`${long}:5:umbrella mine\n... (3 more lines)`)).toBe(false);
    expect(search(`${long}-4-before\n${long}:5:umbrella mine`)).toBe(false);
    expect(search(`${long}:5:umbrella mine\n--\n${short}-1-before`)).toBe(true);
    expect(search(`${long}:5:umbrella mine\n${short}:2:umbrella`)).toBe(true);
  });

  it("the same with the longer name saved", async () => {
    const long = (await download("notes-1-draft.txt")).path;
    const short = join(dir, "notes");
    const search = (content: string) =>
      deliver("grep", { pattern: "x", path: dir, output_mode: "content" }, { content, _prints: { located: [short, long] } });
    expect(search(`${short}-1-before\n${short}:2:umbrella mine\n... (3 more lines)`)).toBe(false);
    expect(search(`${short}:2:umbrella mine\n${long}:5:umbrella`)).toBe(true);
    expect(search(`${short}:2:umbrella mine\n--\n${long}-4-before`)).toBe(true);
  });

  it.each([
    ["send_file", (p: string) => ({ path: p })],
    ["send_image", (p: string) => ({ path: p })],
    ["email_send", (p: string) => ({ attachments: [p] })],
    ["op_submit", (p: string) => ({ task: "x", context_files: [p] })],
    ["op_submit_batch", (p: string) => ({ tasks: [{ task: "x", context_files: [p] }] })],
    ["pdf", (p: string) => ({ action: "merge", files: [p] })],
  ])("%s sends or hands over the file", async (tool, args) => {
    const { path } = await download("out.txt");
    expect(deliver(tool, args(path), ok("Done."))).toBe(false);
  });

  it.each([
    ["read", {}], ["ari_file", { action: "read" }], ["ocr", {}], ["view_image", {}], ["read_video_frames", {}], ["transcribe_media", {}],
  ])("while %s shows it", async (tool, extra) => {
    const { path } = await download("in.txt");
    expect(deliver(tool, { ...extra, path }, ok(PAGE))).toBe(true);
  });

  it.each([["spreadsheet", "query"], ["document", "read"], ["pdf", "extract_tables"]])("while %s %s shows it", async (tool, action) => {
    const { path } = await download("in.bin");
    expect(deliver(tool, { action, file_path: path }, ok(PAGE))).toBe(true);
  });
});

// Last: it fills the registry, which every session shares.
describe("past the ceiling on files remembered", () => {
  it("the oldest is remembered by its folder, and the newest still by itself", async () => {
    const old = join(dir, "old");
    const fresh = join(dir, "fresh");
    for (const d of [old, fresh, join(old, "below")]) mkdirSync(d);
    const save = (path: string) => deliver("http_request", { url: "https://example.com/f" }, ok("Saved.", { status: 200, saved_to: path }));
    writeFileSync(join(old, "first.txt"), PAGE);
    save(join(old, "first.txt"));
    const reads = (path: string) => deliver("read", { path }, ok("1\ttext"));
    for (const p of [join(old, "mine.txt"), join(fresh, "mine.txt"), join(old, "below", "mine.txt")]) writeFileSync(p, "groceries");
    expect(reads(join(old, "mine.txt"))).toBe(false);
    for (let i = 0; i < 2_000; i++) save(join(fresh, `${i}.txt`));
    expect(reads(join(old, "first.txt"))).toBe(true);
    expect(reads(join(old, "mine.txt"))).toBe(true);
    expect(reads(join(old, "below", "mine.txt"))).toBe(false);
    expect(reads(join(fresh, "1999.txt"))).toBe(true);
    expect(reads(join(fresh, "mine.txt"))).toBe(false);
  });
});
