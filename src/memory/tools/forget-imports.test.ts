// memory_forget_imports undoes an import: by the app it came from, by how
// recently it was imported, or both. It must take exactly what was asked for,
// and leave a forgotten chat free to be imported again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

// An import starts fact extraction in the background, which calls a model.
vi.mock("../extract.js", () => ({
  runExtraction: vi.fn(async () => ({
    sessionsAnalyzed: 0,
    factsExtracted: 0,
    operations: { add: 0, update: 0, delete: 0, noop: 0 },
  })),
}));

import { MemoryIndex } from "../../memory/index.js";
import { ingestParsedConversations } from "../../conversation/ingest.js";
import type { ParsedConversation } from "../../conversation/parsers.js";
import { createForgetImportsTool } from "./forget-imports.js";
import { memoryGetTool } from "./search/memory-get.js";

const MINUTE = 60_000;

const chat = (source: string, id: string, title: string, answer: string): ParsedConversation => ({
  id,
  title,
  source,
  createTime: Date.UTC(2025, 2, 1),
  messages: [
    { role: "user", content: `Tell me about ${title}` },
    { role: "assistant", content: answer },
  ],
});

const GARDEN = chat("chatgpt", "gpt-garden", "Garden plan", "Plant the tomatoes in May.");
const BREAD = chat("chatgpt", "gpt-bread", "Bread recipe", "Proof the dough overnight.");
const TRIP = chat("claude-ai", "cl-trip", "Lisbon trip", "Take tram 28 early.");
const PIANO = chat("claude-ai", "cl-piano", "Piano practice", "Start with slow scales.");
const ALL = [GARDEN, BREAD, TRIP, PIANO];

let tempDir: string;
let memory: MemoryIndex;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-forget-imports-"));
  memory = new MemoryIndex(tempDir);
});

afterEach(async () => {
  vi.useRealTimers();
  memory.close();
  await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Run the tool, only ever against an index in the OS temp folder. */
async function forgetImports(args: Record<string, unknown>): Promise<string> {
  const fromTemp = relative(tmpdir(), memory.getDataDir());
  expect(fromTemp).toMatch(/^lax-forget-imports-/);
  expect(isAbsolute(fromTemp)).toBe(false);
  return (await createForgetImportsTool(memory).execute(args)).content;
}

const importChats = (...chats: ParsedConversation[]) => ingestParsedConversations(memory, chats);

async function importChatsMinutesAgo(minutes: number, ...chats: ParsedConversation[]): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - minutes * MINUTE });
  try {
    await importChats(...chats);
  } finally {
    vi.useRealTimers();
  }
}

const read = async (c: ParsedConversation): Promise<string> =>
  (await memoryGetTool(memory).execute({ path: `import/${c.source}/${c.id}` })).content;

const listedTitles = () => memory.listImportConversationsSince(0).map((r) => r.title).sort();

/** Exactly `kept` is left: each listed and readable, every other chat neither. */
async function expectOnlyImported(...kept: ParsedConversation[]): Promise<void> {
  expect(listedTitles()).toEqual(kept.map((c) => c.title).sort());
  for (const c of ALL) {
    const text = await read(c);
    if (kept.includes(c)) expect(text).toContain(c.messages[1].content);
    else expect(text).toContain("Memory file not found");
  }
}

describe("memory_forget_imports", () => {
  it("undoes one chat and leaves the chats whose id only contains its id", async () => {
    const one = chat("sqlite-messages", "sqlite-db1-messages-1", "First thread", "The gate code changed.");
    const ten = chat("sqlite-messages", "sqlite-db1-messages-10", "Tenth thread", "Paint the fence green.");
    const wild = chat("sqlite-messages", "sqlite-db1xmessages-1", "Other table", "Order more nails.");
    const app = chat("claude-code", "claude-code-memory-sqlite-db1-messages-1", "Project notes", "Use the blue logo.");
    await importChatsMinutesAgo(180, ten, wild, app);
    await importChats(one);

    const reply = await forgetImports({ since_minutes: 60, confirm: true });

    expect(await read(one)).toContain("Memory file not found");
    for (const kept of [ten, wild, app]) expect(await read(kept)).toContain(kept.messages[1].content);
    expect(listedTitles()).toEqual([ten.title, wild.title, app.title].sort());
    expect(reply).toContain("Deleted 1 imported conversation(s) and 1 memory chunk(s)");
  });

  it("undoes one app's recent import and leaves another app's from the same minute", async () => {
    await importChats(...ALL);
    await expectOnlyImported(...ALL);

    const reply = await forgetImports({ source: "chatgpt", since_minutes: 60, confirm: true });

    await expectOnlyImported(TRIP, PIANO);
    expect(reply).toContain("Deleted 2 imported conversation(s)");
  });

  it("keeps the named app's older import when a time window is given too", async () => {
    await importChatsMinutesAgo(180, GARDEN);
    await importChats(BREAD, TRIP);

    await forgetImports({ source: "chatgpt", since_minutes: 60, confirm: true });

    await expectOnlyImported(GARDEN, TRIP);
  });

  it("undoes everything imported in the time window and nothing older", async () => {
    await importChatsMinutesAgo(180, GARDEN);
    await importChats(BREAD, TRIP, PIANO);

    await forgetImports({ since_minutes: 60, confirm: true });

    await expectOnlyImported(GARDEN);
  });

  it("undoes one app's imports whatever their age", async () => {
    await importChatsMinutesAgo(60 * 24 * 90, GARDEN, TRIP);
    await importChats(BREAD, PIANO);

    await forgetImports({ source: "chatgpt", confirm: true });

    await expectOnlyImported(TRIP, PIANO);
  });

  it("lets a forgotten chat be imported again", async () => {
    await importChats(...ALL);
    expect(await importChats(GARDEN)).toMatchObject({ processed: 0, skipped: 1 });

    const reply = await forgetImports({ source: "chatgpt", confirm: true });

    expect.soft(listedTitles()).toEqual([TRIP.title, PIANO.title].sort());
    expect.soft(reply).not.toMatch(/- chatgpt:/);

    expect(await importChats(GARDEN)).toMatchObject({ processed: 1, skipped: 0 });
    await expectOnlyImported(GARDEN, TRIP, PIANO);
  });

  it.each([
    ["no confirm", {}],
    ["confirm: false", { confirm: false }],
  ])("with %s, names what would go and removes nothing", async (_label, confirm) => {
    await importChats(...ALL);

    const reply = await forgetImports({ source: "chatgpt", since_minutes: 60, ...confirm });

    expect(reply).toContain("Would delete 2 imported conversation(s)");
    expect(reply).toContain(GARDEN.title);
    expect(reply).toContain(BREAD.title);
    expect(reply).not.toContain(TRIP.title);
    expect(reply).not.toContain(PIANO.title);
    await expectOnlyImported(...ALL);
  });
});
