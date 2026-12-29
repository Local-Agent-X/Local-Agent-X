// Rewriting a fact the user told the agent runs without a card only when what is new
// in it is an exact quote of what they typed or said (owner, 2026-12-26). One word of
// the replacement in their message used to be enough: "it moved to slip 31 in spring"
// passed on "spring".
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { markSentBy } from "../../sent-by.js";
import { toolConfirmationGate } from "../../tool-execution/ask-user-gates.js";
import type { ToolCallContext } from "../../tool-execution/context.js";
import { reasonsOf } from "../../tool-execution/standing-asks.js";
import { MemoryIndex } from "../index.js";
import { authorizeTestFactMutations } from "../test-promotion.test-helper.js";
import { createFactsTools } from "./facts.js";

let dir: string;
let memory: MemoryIndex;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-update-confirm-"));
  mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(dir, { minScore: -1 });
  authorizeTestFactMutations(memory);
});
afterEach(() => { memory.close(); rmSync(dir, { recursive: true, force: true }); });

type Row = Parameters<typeof markSentBy>[0];
const owner = (content: string, extra: object = {}): Row => markSentBy({ role: "user", content } as Row, { who: "owner", ...extra });

/** What the card says of rewriting `fact` as `content`, or null for none. */
async function card(fact: string, content: string, rows: Row[], more: Partial<ToolCallContext> = {}): Promise<string | null> {
  const id = memory.rememberFact(fact).fact!.id!;
  (memory as unknown as { db: InstanceType<typeof Database> }).db.prepare("UPDATE facts SET provenance = 'user_statement' WHERE id = ?").run(id);
  const stored = memory.findOneFact(fact.replace(/@/g, "")).fact!.content;
  const ctx = {
    tool: createFactsTools(memory).find((t) => t.name === "update_fact"), args: { query: stored, content },
    priorMessages: rows, callContext: "local", sessionId: "update-confirm", ...more,
  } as unknown as ToolCallContext;
  await toolConfirmationGate(ctx);
  return reasonsOf(ctx.asks) ?? null;
}

const BOAT = "@Odalys keeps the boat at slip 14";

describe("a correction with the value the user gave", () => {
  it.each<[string, string, string, string]>([
    ["a number", BOAT, "Odalys keeps the boat at slip 31", "she moved it, it is slip 31 now"],
    ["a place", "User lives in Delhi", "User lives in Mumbai", "no, Mumbai!"],
    ["a dose, with a full stop the fact had not", "User takes 5 mg a day", "User takes 7.5 mg a day.", "it's 7.5 mg now"],
    ["a name", "Rosa is the user's wife", "Rosita is the user's wife", "her name is Rosita"],
    ["a tagged name", "The user's wife is @Sammy", "The user's wife is @Sam", "actually my wife is Sam not Sammy"],
    ["a day", "The deadline is Thursday", "The deadline is Friday", "the deadline moved to Friday"],
    ["a longer piece, word for word", "The project uses postgres", "The project switched from postgres to sqlite", "we switched from postgres to sqlite"],
    ["added to the fact", "User takes 5 mg", "User takes 5 mg twice a day", "twice a day now"],
    ["Russian", "User живёт в Дели", "User живёт в Казани", "нет, в Казани"],
    ["Chinese", "用户住在德里", "用户住在孟买", "不对，我住在孟买"],
    ["Japanese", "ユーザーは東京に住んでいます", "ユーザーは大阪に住んでいます", "今は大阪です"],
  ])("runs: %s", async (_what, fact, content, typed) => {
    expect(await card(fact, content, [owner(typed)])).toBeNull();
    expect(await card(fact, content, [owner(typed, { heard: true })])).toBeNull();
  });

  it("runs when nothing changes", async () => {
    expect(await card(BOAT, "@Odalys keeps  the boat at slip 14", [owner("thanks")])).toBeNull();
  });
});

describe("a correction with anything they did not type asks", () => {
  it.each<[string, string, string, string]>([
    ["an invented value beside a word of theirs", BOAT, "Odalys moved the boat to slip 31 in spring", "she moved it last spring"],
    ["a date the model added", BOAT, "Odalys keeps the boat at slip 31 since December 2026", "it is slip 31 now"],
    ["two changes, not typed in one piece", "User works at Acme as a nurse", "User works at Baylor as a manager", "I'm a manager at Baylor now"],
    ["a not the user put another way", "User eats pork", "User does not eat pork", "I don't eat pork anymore"],
    ["part of a number", "User takes 5 mg", "User takes 2 mg", "I take 1/2 mg"],
    ["the sign left out", "The balance is 10", "The balance is 50", "it is -50"],
    ["a number typed as a word", BOAT, "Odalys keeps the boat at slip 31", "slip thirty one"],
    ["only a removal", "User is allergic to peanuts and shellfish", "User is allergic to peanuts", "what am I allergic to?"],
    ["quotation marks that are the change", "My wife is Ana", 'My "wife" is Ana', "my wife is Ana"],
    ["quotation marks round the new value", BOAT, 'Odalys keeps the boat at "slip 31"', "slip 31"],
    ["the not taken out", "User does not eat pork", "User does eat pork", "what do I eat?"],
    ["the fact turned round", "Ana is older than Rosa", "Rosa is older than Ana", "thanks"],
    ["Russian, another form of the word", "User живёт в Дели", "User живёт в Казани", "я переехал в Казань"],
    ["Chinese, one character of a word they typed", "用户住在德里", "用户住在德国", "中国新闻有什么？"],
  ])("%s", async (_what, fact, content, typed) => {
    expect(await card(fact, content, [owner(typed)])).toContain("change something you told it");
  });

  const NEW = "Odalys keeps the boat at slip 31";
  it.each<[string, Row[], Partial<ToolCallContext>]>([
    ["in a paste", [owner('<pasted_content id="1">slip 31</pasted_content> look at this')], {}],
    ["only in an earlier message", [owner("it is slip 31 now"), { role: "assistant", content: "Shall I correct it?" }, owner("yes")], {}],
    ["in someone else's message", [markSentBy({ role: "user", content: "it is slip 31 now" } as Row, { who: "other" })], {}],
    ["in a worker's task", [{ role: "user", content: "it is slip 31 now" }], { callContext: "delegated" }],
  ])("a value %s", async (_where, rows, more) => {
    expect(await card(BOAT, NEW, rows, more)).toContain("change something you told it");
  });

  it("the card says what is not in their message", async () => {
    expect(await card(BOAT, NEW, [owner("she moved it")])).toContain('"31" is not in your last message, word for word.');
    expect(await card("User has a dog and a cat", "User has a dog", [owner("ok")])).toContain("It takes something out and adds nothing.");
  });
});
