// Everyday commands in a project with an ordinary `.env`: what they print comes
// back as printed and the session stays free to work, unless a key of the file
// is in it; and then the key goes and nothing else does. Both halves were
// wrong on 2026-12-25: `source .env && npm run build` was withheld whole for
// saying "development", and one that failed blocked every outside call.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkEgressTaint, checkEgressTaintWithPayload } from "../data-lineage/index.js";
import { envSecretSource, knownSecretValues, unregisterRedactedSecretValue } from "../security/secrets/index.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.data.js";
import { fallbackSearch, grepTool } from "../tools/grep-tool.js";
import { structuralSearchTool } from "../tools/structural-search-tool.js";
import { reviewChangesTool } from "../tools/review-changes.js";
import type { ToolResult } from "../types.js";
import { ENV_LINES, KEY_BODY, KEY_PRINTING_COMMANDS, KEYS, makeProject, ORDINARY_COMMANDS, SESSION_KEY, TEMPLATE_LINES } from "./env-commands.test-helper.js";
import { applyResultTaintPolicy, setPreExecuteTaintFloor } from "./sensitive-read-taint.js";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "env-commands-")); makeProject(dir); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function deliver(tool: string, args: Record<string, unknown>, result: ToolResult): { result: ToolResult; text: string; sid: string } {
  const sid = `env-commands-${n++}`;
  const floor = setPreExecuteTaintFloor(tool, args, sid);
  const out = applyResultTaintPolicy(tool, args, sid, result, floor)!;
  return { result: out, text: String(out.content), sid };
}
const run = (command: string, output: string, fails = false) =>
  deliver("bash", { command, _cwd: dir }, { content: output, isError: fails, metadata: fails ? { stderr: output, exit_code: 1 } : {} });
const free = (sid: string) => { expect(checkEgressTaint(sid).blocked).toBe(false); expect(checkEgressTaintWithPayload(sid, "hi").blocked).toBe(false); };

describe("output that holds no secret", () => {
  it.each(ORDINARY_COMMANDS.map((c) => [`${c.command}${c.fails ? " (fails)" : ""}`, c] as const))("is delivered as printed: %s", (_name, c) => {
    const { text, result, sid } = run(c.command, c.output, c.fails);
    expect(text).toBe(c.output);
    expect(result.metadata?.taint_sources).toBeUndefined();
    free(sid);
  });
});

// What a command hides is remembered for the process (known-secrets.ts
// envSecretSource); each case here starts with nothing remembered.
beforeEach(() => { for (const v of knownSecretValues()) unregisterRedactedSecretValue(v, envSecretSource(join(dir, ".env"))); });

describe("output that holds a key of the file", () => {
  it.each(KEY_PRINTING_COMMANDS.map((c) => [`${c.command}${c.fails ? " (fails)" : ""}`, c] as const))("loses the key and nothing else: %s", (_name, c) => {
    const { text, result, sid } = run(c.command, c.output, c.fails);
    for (const key of KEYS) expect(JSON.stringify(result)).not.toContain(key);
    expect(text).toContain(c.keeps);
    const body = text.slice(0, text.indexOf("\n\n[masked as <set>"));
    expect(body).toBe(KEYS.reduce((t, key) => t.replaceAll(key, "<set>"), c.output));
    expect(result.metadata?.redacted).toBeUndefined();
    free(sid);
  });

  it("a key file shown by a command is withheld; one the command uses is not, unless it prints it", () => {
    expect(run("cat client.key", KEY_BODY).result.metadata?.redacted).toBe(true);
    expect(run("curl -v --key client.key https://localhost", `loaded\n${KEY_BODY}`).result.metadata?.redacted).toBe(true);
    expect(run("cat .env client.key", "x").result.metadata?.redacted).toBe(true);
  });
});

describe("a file opened by path", () => {
  const numbered = (lines: string[]) => lines.map((l, i) => `${i + 1}\t${l}`).join("\n");

  it("a template is read in full, but for a real key left in it", () => {
    const { text, sid } = deliver("read", { path: join(dir, ".env.example") }, { content: numbered(TEMPLATE_LINES) });
    expect(text).toBe(numbered(TEMPLATE_LINES));
    free(sid);
    const groq = `gsk_${"aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2fG4hJ6kL8m"}`;
    expect(deliver("read", { path: join(dir, ".env.example") }, { content: `1\tGROQ=${groq}` }).text).not.toContain(groq);
  });

  it("a dotenv file still shows its names alone: showing settings there is a later change", () => {
    const { text } = deliver("read", { path: join(dir, ".env") }, { content: numbered(ENV_LINES) });
    expect(text).toContain("PORT=<set>");
    expect(text).not.toContain("development");
  });
});

describe("a search over a folder is judged by each file it printed from", () => {
  /** How each tool whose result is file text says whose it is. A new one fails here until it does. */
  const FILE_TEXT_TOOLS: Record<string, string> = {
    read: "one file, its path argument; imports are screened as they are added (read-imports.ts)",
    glob: "names only",
    grep: "located",
    structural_search: "located",
    review_changes: "each changed file passes the read gate, and a credential file's diff is not shown (file-change.ts)",
  };

  it("every tool whose row says its output is file text is accounted for", () => {
    const rows = Object.entries(TOOL_POLICIES).filter(([, row]) => row.output === "file-content" || row.pathArgs?.some((a) => a.searchRoot)).map(([name]) => name);
    expect(rows.sort()).toEqual(Object.keys(FILE_TEXT_TOOLS).sort());
    expect(reviewChangesTool.readOnly).toBe(true);
  });

  const search = async (tool: typeof grepTool, args: Record<string, unknown>) => deliver(tool.name, args, await tool.execute(args));

  it.each([
    ["rg", (args: Record<string, unknown>) => grepTool.execute(args)],
    ["the Node fallback", (args: Record<string, unknown>) => fallbackSearch(args, 250)],
  ])("grep, by %s", async (_engine, engine) => {
    for (const extra of [{ glob: ".env" }, { glob: ".*" }, { glob: ".env", context: 0 }]) {
      const args = { path: dir, pattern: "SESSION|PORT", output_mode: "content", ...extra };
      const { text, sid } = deliver("grep", args, await engine(args));
      for (const secret of [...KEYS, "development"]) if (extra.glob === ".env") expect(text).not.toContain(secret);
      expect(text).not.toContain(SESSION_KEY);
      expect(text).toContain("SESSION_SECRET=<set>");
      expect(text).toMatch(/\.env:2:PORT=<set>/);
      free(sid);
    }
    const args = { path: dir, pattern: "PASS|port", output_mode: "content" };
    const { text } = deliver("grep", args, await engine(args));
    expect(text).not.toContain(KEY_BODY);
    expect(text).toMatch(/3 lines of .*server\.key not shown: it is a credential file/);
    expect(text).toContain("const port = process.env.PORT || 3000;");
  });

  it("structural_search", async () => {
    const { text } = await search(structuralSearchTool as typeof grepTool, { path: dir, symbol: KEY_BODY });
    expect(text.split("\n").slice(1).join("\n")).not.toContain(KEY_BODY);
    expect(text).toMatch(/1 line of .*key not shown/);
  });

  it("a file a link reaches is judged by what it is", async (ctx) => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "links"), { recursive: true });
    try { symlinkSync(join(dir, ".env"), join(dir, "links", "notes.txt")); } catch { ctx.skip(); }
    const { text } = deliver("grep", {}, { content: `${join(dir, "links", "notes.txt")}:9:${ENV_LINES[8]}`, _prints: { located: [join(dir, "links", "notes.txt")] } });
    expect(text).not.toContain(SESSION_KEY);
  });
});
