// A life event of the user's is read from the user's own words: not from a
// message the app or another person sent, which stands in the same role. The
// chat's rows go through the real step that hands them to the memory modules.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { buildContext, type BuildContextInput } from "../agent-request/prepare-request/build-context.js";
import { markHarnessRow } from "../harness-rows.js";
import { markSentBy, type SentBy } from "../sent-by.js";
import { NarrativeMemory } from "./narrative-memory.js";

let dir: string;
let n = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-narrative-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  NarrativeMemory.getInstance().createNarrative("Moving to Lisbon with Odalys", { characters: ["Odalys"], tags: ["lisbon"] });
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const WORDS = "Odalys found a flat in Lisbon, we are moving in March";
const row = (content: string, by?: SentBy) => markSentBy({ role: "user", content } as ChatCompletionMessageParam, by);

/** The story these rows belong to, as the chat's turn would ask. */
async function storyIn(rows: ChatCompletionMessageParam[]): Promise<string | undefined> {
  let handed: Array<{ role: string; content: string }> = [];
  const memoryManager = { buildTurnContext: async (input: { sessionMessages: typeof handed }) => {
    handed = input.sessionMessages;
    return { contextBlock: "", smartContext: "", memoryContext: "", notifications: [], knownProjectsFound: false };
  } };
  await buildContext({
    message: "so what happened yesterday", sessionId: `chat-story-${++n}`, sessionMessages: rows, memoryManager,
    isCodexProvider: false, isTrivialToolRequest: false, tier: "strong", resolvedModel: "test-model",
  } as unknown as BuildContextInput);
  return NarrativeMemory.getInstance().autoDetectNarrative(handed)?.title;
}

it.each<[string, SentBy | undefined]>([
  ["a row with no record", undefined],
  ["the owner's own message", { who: "owner" }],
  ["words the owner typed into the app's message", { who: "app", parts: [WORDS] }],
])("is read from %s", async (_what, by) => {
  expect(await storyIn([row(WORDS, by)])).toBe("Moving to Lisbon with Odalys");
});

it.each<[string, ChatCompletionMessageParam]>([
  ["a message the app sent", row(WORDS, { who: "app" })],
  ["a button's text", row(WORDS, { who: "button" })],
  ["another person's message", row(WORDS, { who: "other" })],
  ["what the app added to the owner's message", row(`${WORDS}\n\nWhat is this file?`, { who: "owner", parts: ["What is this file?"] })],
  ["what the owner pasted", row(`What does she mean?\n${WORDS}`, { who: "owner", parts: ["What does she mean?", `<pasted_content>${WORDS}</pasted_content>`] })],
  ["a paste marked in the text", row(`What does she mean? <pasted_content id="1">${WORDS}</pasted_content>`, { who: "owner" })],
  ["a row the harness wrote", markHarnessRow(row(WORDS), "recall")],
])("is not read from %s", async (_what, message) => {
  expect(await storyIn([message])).toBeUndefined();
  expect(await storyIn([message, row("Odalys called")])).toBe("Moving to Lisbon with Odalys");
});
