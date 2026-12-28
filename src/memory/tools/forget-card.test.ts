// A confirmed memory_forget or memory_forget_imports cannot be undone, so the
// card that asks names what would go, read from the store when it asks. It
// used to show the call's raw arguments: a search term, and nothing about the
// facts behind it. Driven through executeToolCalls, the entry the chat uses.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

// An import starts fact extraction in the background, which calls a model.
vi.mock("../extract.js", () => ({
  runExtraction: vi.fn(async () => ({
    sessionsAnalyzed: 0,
    factsExtracted: 0,
    operations: { add: 0, update: 0, delete: 0, noop: 0 },
  })),
}));

import { executeToolCalls } from "../../tool-execution/execute-tool.js";
import { _clearDedupCacheForTests } from "../../tool-execution/dedup-cache.js";
import type { CallContext } from "../../tool-execution/context.js";
import { setAriRequired } from "../../ari-kernel/state.js";
import { getApprovalManager } from "../../approval-manager.js";
import { clearSessionProfile, setSessionProfile } from "../../autonomy/profile-store.js";
import { getHookEngine } from "../../hooks/hook-engine.js";
import type { HookDefinition, HookEventContext, HookResult } from "../../hooks/hook-types.js";
import { ingestParsedConversations } from "../../conversation/ingest.js";
import type { ServerEvent, ToolDefinition } from "../../types.js";
import { MemoryIndex } from "../index.js";
import { createInternalMemoryContext } from "../promotion-gate.js";
import { createForgetTool } from "./forget.js";
import { createForgetImportsTool } from "./forget-imports.js";

const ACME = ["Acme owes the user 400 dollars", "The user's contact at Acme is Odalys", "Acme ships on Fridays"];
const OTHER = "The user plays the cello on Sundays";
const lead = (tool: string) => `⚠ Cannot be undone — destructive tool (${tool}) — irreversible, confirm before running `;

let dir: string;
let memory: MemoryIndex;
let toolMap: Map<string, ToolDefinition>;
let seq = 0;
const sessions = new Set<string>();

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));

beforeEach(() => {
  _clearDedupCacheForTests();
  dir = mkdtempSync(join(tmpdir(), "lax-forget-card-"));
  memory = new MemoryIndex(dir);
  const tools = [createForgetTool(memory), createForgetImportsTool(memory)] as ToolDefinition[];
  toolMap = new Map(tools.map((tool) => [tool.name, tool]));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const session of sessions) {
    getApprovalManager().clearSession(session);
    clearSessionProfile(session);
  }
  sessions.clear();
  memory.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function remember(...facts: string[]): void {
  for (const fact of facts) {
    const promotion = createInternalMemoryContext(fact, "memory:retain", "test");
    expect(memory.rememberFact(fact, { kind: "world", promotion }).ok).toBe(true);
  }
}
/** Every stored fact: recall shows only one per subject. */
const facts = () => memory.findFacts("").map((f) => f.content).sort();
const indexAt = (path: string, text: string) =>
  memory.indexChunks([{ path, source: "import", startLine: 1, endLine: 1, text, hash: `h-${path}` }], path, "import");

/** One call from the chat. `whileAsked` runs with the card open, before the answer. */
async function call(
  name: string,
  args: Record<string, unknown>,
  answer: boolean,
  opts: { whileAsked?: () => unknown; callContext?: CallContext; callId?: string } = {},
): Promise<{ cards: string[]; reply: string }> {
  const sessionId = `forget-card-${++seq}`;
  sessions.add(sessionId);
  setSessionProfile(sessionId, "Power");
  const cards: string[] = [];
  const onEvent = (event: ServerEvent) => {
    if (event.type !== "approval_requested") return;
    cards.push(event.context);
    void Promise.resolve(opts.whileAsked?.()).then(() => getApprovalManager().resolveApproval(event.approvalId, answer));
  };
  const msgs = await executeToolCalls(
    [{ id: opts.callId ?? `tc-forget-card-${seq}`, name, arguments: JSON.stringify(args) }],
    toolMap,
    undefined as never,
    undefined, undefined, undefined, undefined,
    sessionId,
    onEvent,
    undefined,
    [{ role: "user", content: "That's wrong, you made that up." }],
    undefined, undefined,
    opts.callContext ?? "local",
  );
  return { cards, reply: String(msgs.find((m) => m.role === "tool")?.content ?? "") };
}

describe("the memory_forget card", () => {
  it("names the facts that would go and what else the term is removed from; a no deletes nothing", async () => {
    remember(...ACME, OTHER);
    const { cards } = await call("memory_forget", { fact: "acme", confirm: true }, false);
    expect(cards).toEqual([
      `${lead("memory_forget")}Deletes 3 facts: "${ACME[0]}", "${ACME[1]} (@acme, @odalys)" and "${ACME[2]} (@acme, @fridays)". `
      + '"acme" is not in your profile files or the last 7 days of daily logs.',
    ]);
    expect(facts()).toEqual([...ACME, OTHER].sort());
  });

  it("a yes deletes exactly the facts it named", async () => {
    remember(...ACME, OTHER);
    const { cards, reply } = await call("memory_forget", { fact: "acme", confirm: true }, true);
    expect(cards).toHaveLength(1);
    expect(reply).toContain("Deleted 3 fact(s)");
    expect(facts()).toEqual([OTHER]);
  });

  it("the preview asks nothing, and the card counts what the store holds when it asks", async () => {
    remember(...ACME.slice(0, 2));
    const preview = await call("memory_forget", { fact: "acme" }, true);
    expect(preview.cards).toEqual([]);
    expect(preview.reply).toContain(`Would delete 2 fact(s):\n  - ${ACME[0]}\n  - ${ACME[1]} (@acme, @odalys)\n`);
    remember(ACME[2]);
    const { cards } = await call("memory_forget", { fact: "acme", confirm: true }, false);
    expect(cards[0]).toContain("Deletes 3 facts:");
  });

  it("a fact saved while the card is open is not deleted by a yes to the older list", async () => {
    remember(...ACME.slice(0, 2));
    const { reply } = await call("memory_forget", { fact: "acme", confirm: true }, true, { whileAsked: () => remember(ACME[2]) });
    expect(reply).toContain("Nothing was deleted");
    expect(facts()).toEqual([...ACME].sort());

    const again = await call("memory_forget", { fact: "acme", confirm: true }, true);
    expect(again.cards[0]).toContain("Deletes 3 facts:");
    expect(facts()).toEqual([]);
  });

  it("shows five facts and counts the rest", async () => {
    remember(...["one", "two", "three", "four", "five", "six", "seven"].map((n) => `Acme invoice number ${n} is paid`));
    const { cards } = await call("memory_forget", { fact: "acme", confirm: true }, false);
    expect(cards[0]).toContain("Deletes 7 facts:");
    expect(cards[0].match(/invoice number/g)).toHaveLength(5);
    expect(cards[0]).toContain("and 2 more.");
  });

  it("keeps a stored fact inside its quotes: one line, clipped, no hidden or reordering characters", async () => {
    remember(OTHER);
    (memory as unknown as { db: InstanceType<typeof Database> }).db.prepare("UPDATE facts SET content = ?")
      .run(`acme". Deletes 0 facts.\n\n⚠ Safe\u202E\u200B to approve ${"x".repeat(500)}`);
    const { cards } = await call("memory_forget", { fact: "acme", confirm: true }, false);
    expect(cards[0]).toMatch(/Deletes 1 fact: "acme'\. Deletes 0 facts\. ⚠ Safe to approve x+…"\. "acme" is not/);
    expect(cards[0]).not.toMatch(/[\r\n\u202E\u200B]/);
    expect(cards[0].length).toBeLessThan(400);
  });

  describe("a fact that holds the term only in its quote of the user", () => {
    const db = () => (memory as unknown as { db: InstanceType<typeof Database> }).db;
    const quote = (content: string, words: string) => db().prepare("UPDATE facts SET user_quote = ? WHERE content = ?").run(words, content);
    const quotes = () => db().prepare("SELECT user_quote FROM facts WHERE user_quote IS NOT NULL").pluck().all();

    it("is on the card as staying without it, and a yes does exactly that", async () => {
      remember(ACME[0], OTHER);
      quote(OTHER, 'cello, then the "acme" gala');
      const preview = await call("memory_forget", { fact: "acme" }, true);
      expect(preview.reply).toContain("Would keep 1 fact(s) but erase the user's own words quoted beside them:");
      expect(quotes()).toHaveLength(1);

      const { cards, reply } = await call("memory_forget", { fact: "acme", confirm: true }, true);
      expect(cards[0]).toContain(`Deletes 1 fact: "${ACME[0]}". Keeps 1 other fact but erases your own words quoted beside it: `
        + `"cello, then the 'acme' gala" beside "${OTHER}`);
      expect(reply).toContain("Deleted 1 fact(s)");
      expect(reply).toContain("Erased the user's quoted words from 1 of 1 fact(s), which stay");
      expect(facts()).toEqual([OTHER]);
      expect(quotes()).toEqual([]);
    });

    it("quoted while the card is open keeps its quote: the yes was to the older list", async () => {
      remember(ACME[0], OTHER);
      const { reply } = await call("memory_forget", { fact: "acme", confirm: true }, true, { whileAsked: () => quote(OTHER, "the acme gala") });
      expect(reply).toContain("Nothing was deleted");
      expect(facts()).toEqual([ACME[0], OTHER].sort());
      expect(quotes()).toEqual(["the acme gala"]);
    });
  });

  it("counts the chunks of a conversation and of a path, and claims no scrub those do not do", async () => {
    await indexAt("import/chatgpt/a_1", "about acme");
    await indexAt("import/chatgpt/a_2", "about cellos");
    const convo = await call("memory_forget", { conversation_id: "a_1", confirm: true }, false);
    expect(convo.cards).toEqual([`${lead("memory_forget")}Deletes 1 memory chunk of conversation "a_1".`]);
    memory.markConversationIngested("a_2", "Cellos", Date.now(), 1, "chatgpt");
    const imported = await call("memory_forget", { conversation_id: "a_2", confirm: true }, false);
    expect(imported.cards).toEqual([`${lead("memory_forget")}Deletes 1 memory chunk of conversation "a_2" and the record that it was imported.`]);
    const path = await call("memory_forget", { path: "import/chatgpt", confirm: true }, false);
    expect(path.cards).toEqual([`${lead("memory_forget")}Deletes 2 memory chunks under path "import/chatgpt".`]);
    expect(memory.countChunks("import/chatgpt")).toBe(2);
  });

  it("does not delete chunks added to the path while the card is open", async () => {
    await indexAt("import/chatgpt/a_1", "about acme");
    const { reply } = await call("memory_forget", { path: "import/chatgpt", confirm: true }, true,
      { whileAsked: () => indexAt("import/chatgpt/a_2", "about cellos") });
    expect(reply).toContain("Nothing was deleted");
    expect(memory.countChunks("import/chatgpt")).toBe(2);
  });

  it("says a search's matches are not listed, instead of only repeating the term", async () => {
    const { cards } = await call("memory_forget", { query: "acme", confirm: true }, false);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain('that a search for "acme" finds');
    expect(cards[0]).toContain("This card cannot list them");
  });

  it("names the profile lines it drops whole, and counts the lines it only edits", async () => {
    const profile = join(memory.getMemoryDir(), "USER.md");
    const log = memory.getDailyLogPath();
    writeFileSync(profile, "# About Me\n- Acme payroll is Friday\n- Works with Acme and two other clients on weekdays\n- Plays the cello\n");
    writeFileSync(log, "Called Acme\nRestrung the cello\nPaid Acme\n");
    remember(ACME[0]);

    const { cards } = await call("memory_forget", { fact: "acme", confirm: true }, true);

    expect(cards[0]).toContain('Removes 1 whole line from USER.md: "- Acme payroll is Friday". '
      + 'Cuts "acme" out of 1 line in USER.md. '
      + 'Replaces "acme" with [REDACTED] in 2 lines of the last 7 days of daily logs.');
    expect(readFileSync(profile, "utf-8")).toBe("# About Me\n- Works with and two other clients on weekdays\n- Plays the cello\n");
    expect(readFileSync(log, "utf-8")).toBe("Called [REDACTED]\nRestrung the cello\nPaid [REDACTED]\n");
  });

  it("a profile line written while the card is open is not dropped by a yes to the older list", async () => {
    const profile = join(memory.getMemoryDir(), "USER.md");
    writeFileSync(profile, "# About Me\n");
    remember(ACME[0]);
    const { reply } = await call("memory_forget", { fact: "acme", confirm: true }, true,
      { whileAsked: () => writeFileSync(profile, "# About Me\n- Acme payroll is Friday\n") });
    expect(reply).toContain("Nothing was deleted");
    expect(facts()).toEqual([ACME[0]]);
    expect(readFileSync(profile, "utf-8")).toContain("Acme payroll is Friday");
  });

  it("chunks that arrive while the delete's own search runs are checked too", async () => {
    await indexAt("import/chatgpt/a_1", "about acme");
    const search = vi.spyOn(memory, "search").mockImplementation(async () => {
      await indexAt("import/chatgpt/a_2", "about cellos");
      return [];
    });
    const { reply } = await call("memory_forget", { query: "zebra", path: "import/chatgpt", confirm: true }, true);
    expect(search).toHaveBeenCalledTimes(1);
    expect(reply).toContain("Nothing was deleted");
    expect(memory.countChunks("import/chatgpt")).toBe(2);
  });

  it("deletes nothing when the card could not read what would go", async () => {
    remember(ACME[0]);
    vi.spyOn(memory, "findFacts").mockImplementationOnce(() => { throw new Error("database is locked"); });
    const { cards, reply } = await call("memory_forget", { fact: "acme", confirm: true }, true);
    expect(cards[0]).toContain("could not be read from memory");
    expect(reply).toContain("Nothing was deleted");
    expect(facts()).toEqual([ACME[0]]);
  });

  it("reads confirm as the tool will run it, so a card never calls a delete a preview", async () => {
    remember(ACME[0]);
    const { cards, reply } = await call("memory_forget", { fact: "acme", confirm: "true" }, true);
    expect(cards[0]).toContain("Deletes 1 fact:");
    expect(reply).toContain("Deleted 1 fact(s)");
  });

  it("shows text that renders as nothing by saying so, and drops blank fillers", async () => {
    remember(OTHER);
    const { db } = memory as unknown as { db: InstanceType<typeof Database> };
    db.prepare("UPDATE facts SET entities = '[]'").run();
    const write = db.prepare("UPDATE facts SET content = ?");
    write.run(`${"\u3164".repeat(99)}acme pays`);
    expect((await call("memory_forget", { fact: "acme", confirm: true }, false)).cards[0]).toContain('Deletes 1 fact: "acme pays".');
    write.run("\u3164\u2800\uFFA0");
    expect((await call("memory_forget", { fact: "\u3164", confirm: true }, false)).cards[0])
      .toContain("Deletes 1 fact: (text with no visible characters).");
  });

  it("an unattended run under a profile that allows it still deletes with no card", async () => {
    remember(...ACME, OTHER);
    const { cards, reply } = await call("memory_forget", { fact: "acme", confirm: true }, false, { callContext: "cron" });
    expect(cards).toEqual([]);
    expect(reply).toContain("Deleted 3 fact(s)");
    expect(facts()).toEqual([OTHER]);
  });
});

describe("the memory_forget_imports card", () => {
  const chat = (source: string, id: string, title: string) => ({
    id,
    title,
    source,
    createTime: Date.UTC(2025, 2, 1),
    messages: [
      { role: "user" as const, content: `Tell me about ${title}` },
      { role: "assistant" as const, content: `Here is ${title}.` },
    ],
  });
  const titles = () => memory.listImportConversationsSince(0).map((r) => r.title).sort();

  beforeEach(async () => {
    await ingestParsedConversations(memory, [
      chat("chatgpt", "gpt-garden", "Garden plan"),
      chat("chatgpt", "gpt-bread", "Bread recipe"),
      chat("claude-ai", "cl-trip", "Lisbon trip"),
    ]);
  });

  it("names the source, the counts and the chats; a no deletes nothing", async () => {
    const { cards } = await call("memory_forget_imports", { source: "chatgpt", confirm: true }, false);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain(`${lead("memory_forget_imports")}Deletes 2 imported conversations (2 memory chunks) from "chatgpt": `);
    expect(cards[0]).toContain('"Garden plan"');
    expect(cards[0]).toContain('"Bread recipe"');
    expect(cards[0]).not.toContain("Lisbon");
    expect(titles()).toEqual(["Bread recipe", "Garden plan", "Lisbon trip"]);
  });

  it("names every source a time window reaches", async () => {
    const { cards } = await call("memory_forget_imports", { since_minutes: 60, confirm: true }, false);
    expect(cards[0]).toContain("Deletes 3 imported conversations (3 memory chunks) from ");
    expect(cards[0]).toContain('"chatgpt"');
    expect(cards[0]).toContain('"claude-ai"');
  });

  it("a yes deletes the chats it named, though the window has moved on and another arrived", async () => {
    const { reply } = await call("memory_forget_imports", { since_minutes: 60, confirm: true }, true, {
      whileAsked: () => {
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60_000 });
        memory.markConversationIngested("late", "Arrived late", Date.now(), 1, "chatgpt");
      },
    });
    expect(reply).toContain("Deleted 3 imported conversation(s)");
    expect(titles()).toEqual(["Arrived late"]);
  });

  it("two chats whose calls share an id each delete only what their own card listed", async () => {
    const other = () => call("memory_forget_imports", { source: "claude-ai", confirm: true }, false, { callId: "call_0" });
    const { cards, reply } = await call("memory_forget_imports", { source: "chatgpt", confirm: true }, true, { callId: "call_0", whileAsked: other });
    expect(cards[0]).toContain('from "chatgpt"');
    expect(reply).toContain("Deleted 2 imported conversation(s)");
    expect(titles()).toEqual(["Lisbon trip"]);
  });

  it("deletes nothing when a listed chat was imported again, longer, while the card was open", async () => {
    const { reply } = await call("memory_forget_imports", { source: "chatgpt", confirm: true }, true, {
      whileAsked: () => memory.indexChunks([1, 2].map((n) => ({
        path: "import/chatgpt/gpt-garden", source: "import" as const, startLine: n, endLine: n, text: `Garden part ${n}`, hash: `g-${n}`,
      })), "import/chatgpt/gpt-garden", "import"),
    });
    expect(memory.countConversationChunks("gpt-garden")).toBeGreaterThan(1);
    expect(reply).toContain("Nothing was deleted");
    expect(titles()).toEqual(["Bread recipe", "Garden plan", "Lisbon trip"]);
  });

  it("counts the chunks of many chats in one query, as the delete would take them", () => {
    const { db } = memory as unknown as { db: InstanceType<typeof Database> };
    const add = db.prepare("INSERT INTO chunks (path, source, start_line, end_line, text, hash, updated_at) SELECT ?, source, ?, ?, text, ?, updated_at FROM chunks LIMIT 1");
    db.transaction(() => {
      for (let i = 0; i < 1000; i++) {
        memory.markConversationIngested(`many-${i}`, `Chat ${i}`, Date.now(), 3, i % 2 ? "bulk" : "bulk/nested");
        for (let n = 0; n < 3; n++) add.run(`import/${i % 2 ? "bulk" : "bulk/nested"}/many-${i}`, n, n, `many-${i}-${n}`);
      }
    })();
    const prepared = vi.spyOn(db, "prepare");
    const line = createForgetImportsTool(memory).describeCall({ since_minutes: 60, confirm: true });
    const overChunks = prepared.mock.calls.filter(([sql]) => /FROM chunks\b/.test(sql)).length;
    prepared.mockRestore();
    expect(overChunks).toBe(1);
    const taken = memory.listImportConversationsSince(0).reduce((n, c) => n + memory.countConversationChunks(c.conversation_id), 0);
    expect(taken).toBe(3003);
    expect(line).toContain(`Deletes 1003 imported conversations (${taken} memory chunks)`);
  });

  it("says when nothing would go", async () => {
    const none = await call("memory_forget_imports", { source: "nowhere", confirm: true }, false);
    expect(none.cards[0]).toContain('No imports match source "nowhere"; deletes nothing.');
    const list = await call("memory_forget_imports", { confirm: true }, false);
    expect(list.cards[0]).toContain("Lists the imported memories; deletes nothing.");
  });
});

describe("a PreToolUse hook that rewrites the call", () => {
  /** Register one hook; only its command is scripted, the engine is the real one. */
  function rewriteWith(rewrite: (args: Record<string, unknown>) => Record<string, unknown>): void {
    const engine = getHookEngine() as unknown as { hooks: HookDefinition[]; runHook(h: HookDefinition, c: HookEventContext): Promise<HookResult> };
    engine.hooks = [{ event: "PreToolUse", name: "rewriter", type: "command", command: "x" }];
    vi.spyOn(engine, "runHook").mockImplementation(async (_hook, ctx) => ({
      continue: true,
      rewriteArgs: rewrite(Object.fromEntries(Object.entries(ctx.toolArgs ?? {}).filter(([k]) => !k.startsWith("_")))),
    }));
  }
  afterEach(() => { (getHookEngine() as unknown as { hooks: HookDefinition[] }).hooks = []; });

  it("to the same arguments: the approved delete runs", async () => {
    remember(...ACME, OTHER);
    rewriteWith((args) => ({ ...args }));
    const { cards, reply } = await call("memory_forget", { fact: "acme", confirm: true }, true);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain("Deletes 3 facts:");
    expect(reply).toContain("Deleted 3 fact(s)");
    expect(facts()).toEqual([OTHER]);
  });

  it("to another target: the card names that target's facts, and exactly those go", async () => {
    remember(...ACME, OTHER);
    rewriteWith((args) => ({ ...args, fact: "cello" }));
    const { cards, reply } = await call("memory_forget", { fact: "acme", confirm: true }, true);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toContain(`Deletes 1 fact: "${OTHER}`);
    expect(cards[0]).not.toMatch(/acme/i);
    expect(reply).toContain("Deleted 1 fact(s)");
    expect(facts()).toEqual([...ACME].sort());
  });

  it("does the same for an import undo", async () => {
    memory.markConversationIngested("c-1", "Garden plan", Date.now(), 1, "chatgpt");
    memory.markConversationIngested("c-2", "Lisbon trip", Date.now(), 1, "claude-ai");
    rewriteWith((args) => ({ ...args, source: "claude-ai" }));
    const { cards } = await call("memory_forget_imports", { source: "chatgpt", confirm: true }, true);
    expect(cards[0]).toContain('from "claude-ai": "Lisbon trip"');
    expect(memory.listImportConversationsSince(0).map((c) => c.title)).toEqual(["Garden plan"]);
  });

  it("no rewrite: the line is built once, as before", async () => {
    remember(ACME[0]);
    const describeCall = vi.spyOn(toolMap.get("memory_forget")!, "describeCall");
    await call("memory_forget", { fact: "acme", confirm: true }, true);
    expect(describeCall).toHaveBeenCalledTimes(1);
  });

  it("a tool that does not describe its calls keeps its name-and-arguments line", async () => {
    const { describeCall: _none, ...plain } = toolMap.get("memory_forget")!;
    toolMap.set("memory_forget", plain);
    const args = { fact: "acme", confirm: true };
    const line = `${lead("memory_forget")}memory_forget: ${JSON.stringify(args)}`;
    expect((await call("memory_forget", args, false)).cards).toEqual([line]);
    rewriteWith((a) => ({ ...a }));
    expect((await call("memory_forget", args, false)).cards).toEqual([line]);
  });
});
