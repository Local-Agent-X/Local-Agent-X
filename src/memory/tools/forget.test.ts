// memory_forget's query mode deletes the chunks of the paths that matched —
// exactly those paths. It used to delete by substring, so forgetting a hit at
// `notes/a.md` also wiped `notes/a.md.bak` and `x/notes/a.md`, which the query
// never matched.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { MemoryIndex } from "../../memory/index.js";
import { PERSONALITY_FILES, readPersonalityFile } from "../personality.js";
import { createInternalMemoryContext } from "../promotion-gate.js";
import type { Chunk } from "../types.js";
import { appendToDailyLogSafely } from "../write-safely.js";
import { createForgetTool } from "./forget.js";

let tempDir: string;
let memory: MemoryIndex;

const chunkAt = (path: string, text: string): Chunk =>
  ({ path, source: "memory-file", startLine: 1, endLine: 1, text, hash: `h-${path}` });

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-forget-"));
  mkdirSync(join(tempDir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(tempDir);
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

const countAt = (path: string): number =>
  (memory["db"].prepare("SELECT COUNT(*) AS n FROM chunks WHERE path = ?").get(path) as { n: number }).n;

describe("forgetChunksAtPath", () => {
  it("removes one path and leaves the paths that merely contain it", async () => {
    await memory.indexChunks([chunkAt("notes/a.md", "zebra facts")], "notes/a.md", "memory-file");
    await memory.indexChunks([chunkAt("notes/a.md.bak", "backup copy")], "notes/a.md.bak", "memory-file");
    await memory.indexChunks([chunkAt("x/notes/a.md", "other project")], "x/notes/a.md", "memory-file");

    expect(memory.forgetChunksAtPath("notes/a.md")).toBe(1);

    expect(countAt("notes/a.md")).toBe(0);
    expect(countAt("notes/a.md.bak")).toBe(1);
    expect(countAt("x/notes/a.md")).toBe(1);
  });
});

describe("memory_forget query mode", () => {
  it("forgets each hit's exact path once, never by substring", async () => {
    const hit = (path: string) => ({ path, source: "memory-file", snippet: "zebra", score: 0.9 });
    const stub = {
      memoryDir: join(tempDir, "memory"),
      search: vi.fn(async () => [hit("notes/a.md"), hit("notes/a.md")]),
      forgetChunksAtPath: vi.fn(() => 1),
      forgetChunks: vi.fn(() => 99),
    };
    const tool = createForgetTool(stub as unknown as MemoryIndex);

    const res = await tool.execute({ query: "zebra", confirm: true });

    expect(stub.forgetChunksAtPath.mock.calls).toEqual([["notes/a.md"]]);
    expect(stub.forgetChunks).not.toHaveBeenCalled();
    expect(res.content).toContain("Deleted 1 chunk(s)");
  });
});

// A call that does not say `confirm: true` gets no approval card
// (irreversible-tools.ts), so it may only preview; a confirmed forget must
// also leave the profile and the daily logs, or a later chat reads it there.
describe("memory_forget on a real index", () => {
  const TERM = "Quillfeather";
  const FACT = "User's parrot is named Quillfeather";
  const OTHER_FACT = "User plays the cello on Sundays";
  const CONVO = "import/chatgpt/convo-parrot";
  const OTHER_CONVO = "import/chatgpt/convo-cello";
  const PROFILE = [
    "# About Me",
    "",
    "- Name: Odalys",
    "",
    "## Family & People",
    `- ${TERM}`,
    `- Pets (Biscuit, ${TERM})`,
    "- Sister lives in Port Avila",
    "",
  ].join("\n");

  let profilePath: string;
  let logPath: string;

  beforeEach(async () => {
    const fromTemp = relative(tmpdir(), memory.getMemoryDir());
    expect(fromTemp.startsWith("..") || isAbsolute(fromTemp)).toBe(false);

    for (const fact of [FACT, OTHER_FACT]) {
      const promotion = createInternalMemoryContext(fact, "memory:retain", "test");
      expect(memory.rememberFact(fact, { kind: "world", promotion }).ok).toBe(true);
    }
    profilePath = join(memory.getMemoryDir(), PERSONALITY_FILES.user);
    writeFileSync(profilePath, PROFILE, "utf-8");
    logPath = memory.getDailyLogPath();
    writeFileSync(logPath, "", "utf-8");
    for (const line of [`Took ${TERM} to the vet`, "Restrung the cello"]) {
      appendToDailyLogSafely({
        memory, content: line, source: "tool", sessionId: "sess-a",
        promotion: createInternalMemoryContext(line, logPath, "test"),
      });
    }
    await memory.indexChunks([{ ...chunkAt(CONVO, `We talked about ${TERM} the parrot`), source: "import" }], CONVO, "import");
    await memory.indexChunks([{ ...chunkAt(OTHER_CONVO, "We talked about cello strings"), source: "import" }], OTHER_CONVO, "import");
  });

  const forget = (args: Record<string, unknown>) => createForgetTool(memory).execute(args);
  const recalledFacts = () => memory.recallRecentFacts().map((f) => f.content).sort();
  const searchPaths = async (query: string) =>
    (await memory.search(query, { maxResults: 20, minScore: 0.3 })).map((r) => r.path);
  const onDisk = () => ({ profile: readFileSync(profilePath, "utf-8"), log: readFileSync(logPath, "utf-8") });

  async function expectOnlyPreviewed(args: Record<string, unknown>, preview: string[]): Promise<void> {
    const before = onDisk();
    expect(before.log).toContain(TERM);

    const res = await forget(args);

    for (const text of preview) expect(res.content).toContain(text);
    expect(res.content).toContain("To confirm deletion, call memory_forget again with confirm: true");
    expect(res.content).not.toMatch(/Deleted|Redacted/);
    expect(recalledFacts()).toEqual([OTHER_FACT, FACT].sort());
    expect(countAt(CONVO)).toBe(1);
    expect(countAt(OTHER_CONVO)).toBe(1);
    expect(onDisk()).toEqual(before);
  }

  async function expectScrubbedFromFiles(logBefore: string): Promise<void> {
    // The line that was only the term is gone; the shared line loses just it.
    expect(onDisk().profile).toBe(
      PROFILE.replace(`- ${TERM}\n`, "").replace(`(Biscuit, ${TERM})`, "(Biscuit)"),
    );
    const nextChat = await readPersonalityFile(memory.getMemoryDir(), "user");
    expect(nextChat).toContain("Pets (Biscuit)");
    expect(nextChat).not.toContain(TERM);
    expect(logBefore).toContain(`Took ${TERM} to the vet`);
    expect(onDisk().log).toBe(logBefore.replace(TERM, "[REDACTED]"));
  }

  it.each([
    ["no confirm", {}],
    ["confirm: false", { confirm: false }],
    ["confirm: \"true\" (a string)", { confirm: "true" }],
    ["confirm: 1", { confirm: 1 }],
  ])("by fact with %s only previews: fact, profile and daily log stay as they were", async (_label, confirm) => {
    await expectOnlyPreviewed({ fact: TERM, ...confirm }, ["Would delete 1 fact(s):", FACT]);
  });

  it.each([
    ["query", { query: TERM }, ["matching memory chunk(s):", "[import] We talked about"]],
    ["conversation_id", { conversation_id: "convo-parrot" }, ["Would delete 1 chunk(s) from conversation convo-parrot"]],
    ["path", { path: CONVO }, [`Would delete 1 chunk(s) matching path "${CONVO}"`]],
  ])("by %s with no confirm only previews", async (_mode, args, preview) => {
    await expectOnlyPreviewed(args, preview);
  });

  it("a confirmed forget by fact removes the fact and scrubs it from the profile and daily log", async () => {
    const { log } = onDisk();

    const res = await forget({ fact: TERM, confirm: true });

    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("Deleted 1 fact(s)");
    expect(memory.findFacts(TERM)).toEqual([]);
    expect(recalledFacts()).toEqual([OTHER_FACT]);
    await expectScrubbedFromFiles(log);
  });

  it("a confirmed forget by query removes what matched and scrubs it from the profile and daily log", async () => {
    const { log } = onDisk();
    expect(await searchPaths(TERM)).toContain(CONVO);

    const res = await forget({ query: TERM, confirm: true });

    expect(res.isError).toBeFalsy();
    expect(await searchPaths(TERM)).toEqual([]);
    expect(await searchPaths("cello strings")).toContain(OTHER_CONVO);
    await expectScrubbedFromFiles(log);
  });
});
