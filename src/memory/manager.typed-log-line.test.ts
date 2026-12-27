/**
 * The daily log's "User:" line, from the turn to the file.
 *
 * The app copies the line from the words the user typed; no model writes it.
 * It is therefore logged whatever the words are, and only ever from them.
 *
 * The manager, the write gate and the store are the real ones. The passes that
 * ask a model (facts, plans, the profile) play no part here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("./auto-extract.js", () => ({ autoExtractAndSave: async () => {} }));
vi.mock("./extraction-coalescer.js", () => ({ requestEndOfTurnExtraction: () => {} }));
vi.mock("../calendar/notice.js", () => ({ noticePlansInTurn: async () => 0 }));

const { MemoryIndex } = await import("./index.js");
const { MemoryManager } = await import("./manager.js");

const REPLY = "User: I am moving to Denver, so list the movers.";

let dir: string;
let memory: InstanceType<typeof MemoryIndex>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-typed-log-line-"));
  memory = new MemoryIndex(dir, { minScore: -1 });
});
afterEach(() => {
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

async function logAfter(turn: { userMessage: string; typedText?: string }): Promise<string> {
  await new MemoryManager(memory).persistTurn({ ...turn, agentResponse: REPLY, sessionId: "chat-log", turnMessages: null });
  const path = memory.getDailyLogPath();
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
}
/** What stands after "User: " on the log's one such line. */
async function copied(userMessage: string): Promise<string | undefined> {
  return /User: (.*)/.exec(await logAfter({ userMessage }))?.[1];
}

describe("a message with no words an overlap check could weigh", () => {
  it.each([
    ["only emoji", "🎉🎉🎉 🚀🚀🚀 ❤️❤️"],
    ["only punctuation and single digits", "1 + 1 = 2 ? 3 - 1 = 2 !"],
    ["only words too common to weigh", "that is my project, and I am the user"],
  ])("still gets its line: %s", async (_name, message) => {
    expect(await copied(message)).toBe(message);
  });
});

describe("what is copied", () => {
  it("is the first 300 characters, line breaks as spaces", async () => {
    expect(await copied(`first line\nsecond line ${"x".repeat(400)}`)).toBe(`first line second line ${"x".repeat(277)}`);
  });

  it.each([
    ["an emoji", "🚀"],
    ["a letter and its combining accent", "e\u0301"],
  ])("ends before %s that crosses the 300th", async (_name, character) => {
    expect(await copied(`${"x".repeat(299)}${character} and more`)).toBe("x".repeat(299));
  });
});

describe("a turn whose words are not the user's", () => {
  it.each(["", "  \n "])("logs no line when nothing was typed (%j)", async (typedText) => {
    expect(await logAfter({ userMessage: "A background task ended: the report is in.", typedText })).not.toContain("User:");
  });

  it.each([
    ["zero-width spaces", "\u200b".repeat(11)],
    ["zero-width spaces among blanks", " \u200b\n".repeat(6)],
    ["control characters", "\u0001".repeat(11)],
  ])("logs no bare line when nothing typed is left to write: %s", async (_name, userMessage) => {
    expect(await logAfter({ userMessage })).not.toContain("User:");
  });

  it("logs only the typed part, never the app's words or the model's reply", async () => {
    const log = await logAfter({ userMessage: "A background task ended.\n\n🎉🎉🎉 🚀🚀🚀", typedText: "🎉🎉🎉 🚀🚀🚀" });
    expect(log.match(/User:/g)).toHaveLength(1);
    expect(log).toContain("User: 🎉🎉🎉 🚀🚀🚀");
    expect(log).not.toContain("background task");
    expect(log).not.toContain("Denver");
  });
});
