// A fact the user told the agent is forgotten only after a card, whatever their
// latest message says (owner, 2026-12-26: "always show the card for facts the
// user told it"). "delete the temp file" used to let any such fact go unasked.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { MemoryIndex } from "../index.js";
import { authorizeTestFactMutations } from "../test-promotion.test-helper.js";
import { createFactsTools } from "./facts.js";
import { toolConfirmationGate } from "../../tool-execution/ask-user-gates.js";
import { requireApprovalPhase } from "../../tool-execution/require-approval.js";
import type { ToolCallContext } from "../../tool-execution/context.js";
import { setSessionProfile, clearSessionProfile } from "../../autonomy/profile-store.js";
import { getApprovalManager } from "../../approval-manager.js";
import type { ServerEvent, ToolDefinition } from "../../types.js";

const PARAPHRASED = "agent-tool:auto-model-clean-user-statement";
let dir: string;
let memory: MemoryIndex;
let forget: ToolDefinition;
const sessions: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-forget-always-asks-"));
  mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(dir);
  authorizeTestFactMutations(memory);
  forget = createFactsTools(memory).find((t) => t.name === "forget")! as ToolDefinition;
});
afterEach(() => {
  for (const s of sessions.splice(0)) clearSessionProfile(s);
  try { memory.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
});

function seed(content: string, provenance: string | null, sourceFile?: string): number {
  const id = memory.rememberFact(content, { kind: "experience" }).fact!.id!;
  const { db } = memory as unknown as { db: InstanceType<typeof Database> };
  db.prepare("UPDATE facts SET provenance = ? WHERE id = ?").run(provenance, id);
  if (sourceFile) db.prepare("UPDATE facts SET source_file = ? WHERE id = ?").run(sourceFile, id);
  return id;
}

/** One forget through the gate and the approval phase; the user says no to any card. */
async function cardsFor(query: string, userText: string): Promise<{ cards: number; outcome: string }> {
  const sessionId = `forget-always-asks-${Math.random().toString(36).slice(2)}`;
  setSessionProfile(sessionId, "Autonomous");
  sessions.push(sessionId);
  const events: ServerEvent[] = [];
  const c = {
    tc: { id: "tc-forget", name: "forget", arguments: "{}" },
    tool: forget, sessionId, callContext: "local", args: { query },
    priorMessages: [{ role: "user", content: userText }],
    onEvent: (e: ServerEvent) => {
      events.push(e);
      if (e.type === "approval_requested") getApprovalManager().resolveApproval(e.approvalId, false);
    },
    approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
  await toolConfirmationGate(c);
  const { kind } = await requireApprovalPhase(c);
  return { cards: events.filter((e) => e.type === "approval_requested").length, outcome: kind };
}

describe("forgetting a fact the user told the agent shows a card", () => {
  it.each([
    ["is about deleting something else", "delete the temp file"],
    ["asks for this very fact to be forgotten", "forget that I live in Lisbon"],
    ["asks for nothing to be forgotten", "what's the weather like?"],
  ])("when the latest message %s", async (_when, userText) => {
    const id = seed("@user lives in Lisbon", "user_statement");
    expect(await cardsFor("Lisbon", userText)).toEqual({ cards: 1, outcome: "halt" });
    expect(memory.findOneFact("Lisbon").fact?.id).toBe(id);
  });
});

describe("a fact a model wrote is forgotten with no card, as before", () => {
  it.each(["delete the temp file", "what's the weather like?"])("latest message: %s", async (userText) => {
    seed("@user seems to like dark mode", "assistant");
    expect(await cardsFor("dark mode", userText)).toMatchObject({ cards: 0 });
  });
});

// skippedBefore is what the keyword rule did, written out: it skipped the card
// for every message with the keyword, and for every fact not the user's.
describe("no combination skips a card that was shown before", () => {
  const combinations = [
    { whose: "quoted from the user", provenance: "user_statement", source: undefined, keyword: false, skippedBefore: false, skips: false },
    { whose: "quoted from the user", provenance: "user_statement", source: undefined, keyword: true, skippedBefore: true, skips: false },
    { whose: "the user's, paraphrased", provenance: "assistant", source: PARAPHRASED, keyword: false, skippedBefore: false, skips: false },
    { whose: "the user's, paraphrased", provenance: "assistant", source: PARAPHRASED, keyword: true, skippedBefore: true, skips: false },
    { whose: "of no recorded origin", provenance: null, source: undefined, keyword: false, skippedBefore: false, skips: false },
    { whose: "of no recorded origin", provenance: null, source: undefined, keyword: true, skippedBefore: true, skips: false },
    { whose: "a model's own", provenance: "assistant", source: undefined, keyword: false, skippedBefore: true, skips: true },
    { whose: "a model's own", provenance: "assistant", source: undefined, keyword: true, skippedBefore: true, skips: true },
  ];
  it.each(combinations)("a fact $whose, keyword in the message: $keyword", ({ provenance, source, keyword, skippedBefore, skips }) => {
    seed("@user lives in Lisbon", provenance, source);
    const userText = keyword ? "please remove the old logs" : "how are the logs looking?";
    const skipsNow = forget.confirmWithUser!({ query: "Lisbon" }, { userText }) === null;
    expect(skipsNow).toBe(skips);
    if (skipsNow) expect(skippedBefore).toBe(true);
  });

  it.each(["please remove the old logs", "how are the logs looking?"])("no single match asks nothing, as before: %s", (userText) => {
    seed("@user lives in Lisbon", "user_statement");
    expect(forget.confirmWithUser!({ query: "nothing like this" }, { userText })).toBeNull();
    expect(forget.confirmWithUser!({ query: " " }, { userText })).toBeNull();
  });
});
