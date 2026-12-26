/**
 * Whose words persistTurn hands the plan notice (calendar/notice.ts).
 *
 * A plan it finds is recorded with no question asked. After a turn that read
 * outside content only the user's own words may put one there, and a message
 * the app wrote (a worker's report on a page it read) is not theirs.
 *
 * The notice and its extraction are the real ones, over a model that finds the
 * plans whose words it is shown and a calendar that only remembers the calls.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryIndex } from "./index.js";

const ACME = "Meeting with Acme moved to Friday 3pm";
const GREG = "dinner with Greg tomorrow at 5pm";
const REPORT = `(A background task ended.) It read acme.example and says: ${ACME}.`;
const REPLY = "The report is in.";

const { noticed, prompts, recorded } = vi.hoisted(() => ({
  noticed: [] as Array<{ input: Record<string, unknown>; done: Promise<number> }>,
  prompts: [] as string[],
  recorded: [] as string[],
}));
vi.mock("./auto-extract.js", () => ({ autoExtractAndSave: async () => {} }));
vi.mock("./write-safely.js", () => ({ appendToDailyLogSafely: () => {} }));
vi.mock("./extraction-coalescer.js", () => ({ requestEndOfTurnExtraction: () => {} }));
vi.mock("../calendar/notice.js", async (importOriginal) => {
  const { noticePlansInTurn } = await importOriginal<typeof import("../calendar/notice.js")>();
  const { extractPlansWithLLM } = await import("../classifiers/plan-extract.js");
  const llm = async (_system: string, prompt: string) => {
    prompts.push(prompt);
    const plans = [[ACME, "2026-11-20T15:00:00"], [GREG, "2026-11-15T17:00:00"]]
      .filter(([words]) => prompt.includes(words))
      .map(([words, start]) => ({ what: words, start, evidence: words }));
    return JSON.stringify({ plans });
  };
  return {
    noticePlansInTurn: (input: Parameters<typeof noticePlansInTurn>[0]) => {
      const done = noticePlansInTurn(input, {
        now: () => new Date("2026-11-14T10:00:00"),
        extract: (given) => extractPlansWithLLM(given, { _llm: llm }),
        record: async (plan) => { recorded.push(plan.title); return { recorded: null, clashes: [] }; },
      });
      noticed.push({ input, done });
      return done;
    },
  };
});

const { MemoryManager } = await import("./manager.js");

/** Save one turn, and wait for the notice it starts and does not wait on. */
async function saved(turn: { userMessage: string; typedText?: string; hasExternalTaint?: boolean }): Promise<Record<string, unknown>> {
  const manager = new MemoryManager({ getDailyLogPath: () => "daily.md" } as unknown as MemoryIndex);
  await manager.persistTurn({ ...turn, agentResponse: REPLY, sessionId: "chat-plans", turnMessages: null });
  await vi.waitFor(() => expect(noticed).toHaveLength(1), { timeout: 10_000 });
  await noticed[0].done;
  return noticed[0].input;
}

beforeEach(() => {
  noticed.length = 0;
  prompts.length = 0;
  recorded.length = 0;
});

describe("plans after a turn that read outside content", () => {
  it("a plan in the app's part of the message is not the user's: only what they typed is read", async () => {
    const input = await saved({ userMessage: `${REPORT}\n\nok`, typedText: "ok", hasExternalTaint: true });
    expect(input).toEqual({ userMessage: "ok", assistantResponse: REPLY, sessionId: "chat-plans", hasExternalTaint: true });
    expect(prompts).toEqual([]);
    expect(recorded).toEqual([]);
  });

  it("a message the app wrote whole records nothing and asks no model", async () => {
    const input = await saved({ userMessage: REPORT, typedText: "", hasExternalTaint: true });
    expect(input.userMessage).toBe("");
    expect(prompts).toEqual([]);
    expect(recorded).toEqual([]);
  });

  it("a plan the user typed beside the app's words is recorded, and the app's is not", async () => {
    await saved({ userMessage: `${REPORT}\n\n${GREG}`, typedText: GREG, hasExternalTaint: true });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("Acme");
    expect(recorded).toEqual([GREG]);
  });

  it("a message with no typed part named, as a spoken turn saves it, is the user's whole", async () => {
    const input = await saved({ userMessage: GREG, hasExternalTaint: true });
    expect(input.userMessage).toBe(GREG);
    expect(recorded).toEqual([GREG]);
  });
});

describe("plans after a turn that read nothing outside", () => {
  it.each([
    ["ok", false], ["ok", undefined], ["", false], ["", undefined],
  ])("the whole message is read, whoever wrote it (typed %j, taint %s)", async (typedText, hasExternalTaint) => {
    const userMessage = `${REPORT}\n\n${typedText}`;
    const input = await saved({ userMessage, typedText, hasExternalTaint });
    expect(input).toEqual({ userMessage, assistantResponse: REPLY, sessionId: "chat-plans", hasExternalTaint });
    expect(recorded).toEqual([ACME]);
  });
});
