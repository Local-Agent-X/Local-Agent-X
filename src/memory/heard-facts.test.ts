/**
 * A fact resting on what speech-to-text heard says so. The transcript counts as
 * the owner's words, but it proves what was transcribed, not what was said, so
 * a save made in a spoken turn is stored and recalled as heard, and the same
 * save made in a typed turn is not. Nothing else about the fact differs.
 *
 * The voice turn's claim, the approval phase, the fact tools and the store are
 * the real ones; only the model call that proposes a fact is replaced.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { SecurityLayer } from "../security/index.js";
import type { ServerContext } from "../server-context.js";
import type { Session } from "../types.js";
import type { RetainedFact } from "./types.js";

const dataDir = mkdtempSync(join(tmpdir(), "lax-heard-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;

const SAID = "I moved to Tacoma and work nights at the harbor";
const SAVED = "User moved to Tacoma and works nights at the harbor";
const OWN_WORDS = "User prefers a quiet neighbourhood by the water";
const QUOTE = "work nights at the harbor";

vi.mock("../classifiers/identity-extract.js", () => ({
  extractIdentityFactsWithLLM: async (userMessage: string) => ({
    ongoing_state: [SAVED], evidence_spans: { ongoing_state: [userMessage] },
  }),
}));

// Asked for after a turn too, and no part of where a fact came from.
vi.mock("../calendar/notice.js", () => ({ noticePlansInTurn: async () => {} }));
vi.mock("./extraction-coalescer.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./extraction-coalescer.js")>(), requestEndOfTurnExtraction: () => {},
}));

const { createContext } = await import("../tool-execution/context.js");
const { requireApprovalPhase } = await import("../tool-execution/require-approval.js");
const { whoAsked } = await import("../tool-execution/who-asked.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const { getTurnRegistry, releaseTurn } = await import("../session/turn-lock.js");
const { learnableText, OWNER_TURN, recordTurnStarter, startedWithAppWords, turnStarterOf } = await import("../session/turn-starter.js");
const { claimVoiceTurn, commitVoiceTurn } = await import("../server/voice-turn-guard.js");
const { handleChatStatusRoutes } = await import("../routes/agents/chats.js");
const { recordExternalIngestion, clearExternalIngestion } = await import("../data-lineage/external.js");
const { MID_TURN_TEXT_PREFIX } = await import("../canonical-loop/public/message-ids.js");
const { MemoryIndex } = await import("./index.js");
const { MemoryManager } = await import("./manager.js");
const { createFactsTools } = await import("./tools/facts.js");
const { factTrustSuffix, isUserReported, standsAsHigh } = await import("./fact-provenance-label.js");
const { backgroundMayEnd } = await import("./index-facts-invalidate.js");

const HEARD = "speech-to-text";
let dir: string;
let memory: InstanceType<typeof MemoryIndex>;
let session: string;
let seq = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-heard-memory-"));
  memory = new MemoryIndex(dir, { minScore: -1 });
  session = `heard-${seq++}`;
  setSessionProfile(session, "Power");
});

afterEach(() => {
  releaseTurn(session);
  clearExternalIngestion(session);
  clearSessionProfile(session);
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

type Turn = "spoken" | "typed";

async function startTurn(turn: Turn): Promise<void> {
  releaseTurn(session);
  if (turn === "spoken") {
    expect(await claimVoiceTurn(session, new AbortController().signal)).not.toBeNull();
    return;
  }
  expect(getTurnRegistry().acquireTurn(session, new AbortController(), "chat")).toBe(true);
  recordTurnStarter(session, OWNER_TURN);
}

/** The user presses stop, and the turn does not end in the time it is given:
 *  it is aborted, then its slot, with the turn's record, is released under it
 *  while it is still finishing. Until then the record stays. */
async function pressStop(): Promise<void> {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ sessionId: session }))]), { headers: {}, method: "POST" });
  const res = { setHeader() {}, writeHead() {}, end() {} };
  await handleChatStatusRoutes("POST", new URL("http://localhost/api/chats/stop"), req as unknown as IncomingMessage,
    res as unknown as ServerResponse, { chatWs: { stopChat: () => false } } as unknown as ServerContext, "operator");
  expect(getTurnRegistry().holder(session)?.abortController.signal.aborted).toBe(true);
  expect(turnStarterOf(session)).not.toBeNull();
  releaseTurn(session);
  expect(turnStarterOf(session)).toBeNull();
}

/** One call to a fact tool through the real approval phase, answering SAID, or
 *  the `rows` given. `beforeRun` happens once the call is approved. */
async function call(name: "remember" | "update_fact", input: Record<string, unknown>, rows = [SAID], beforeRun?: () => Promise<void>): Promise<void> {
  const args: Record<string, unknown> = { ...input, _sessionId: session };
  const priorMessages: ChatCompletionMessageParam[] = rows.map((content) => ({ role: "user", content }));
  const ctx = createContext({
    tc: { id: `tc-${session}`, name, arguments: JSON.stringify(args) },
    toolMap: new Map(), security: {} as SecurityLayer, sessionId: session,
    callContext: "local", operationId: `op-${session}`, priorMessages,
  });
  ctx.args = args;
  expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
  await beforeRun?.();
  const saved = await createFactsTools(memory).find((t) => t.name === name)!.execute(args);
  expect(saved.isError, saved.content).toBeFalsy();
}

const facts = (): RetainedFact[] => memory.recallByKind("observation");

describe("a fact saved with the remember tool", () => {
  it.each<[Turn, string]>([
    ["spoken", "agent-tool:user-statement:heard"],
    ["typed", "agent-tool:user-statement"],
  ])("whose words are found in a %s message is stored as %s", async (turn, source) => {
    await startTurn(turn);
    await call("remember", { content: SAID, quote: SAID, provenance: "user_statement" });
    const [fact] = facts();
    expect(fact).toMatchObject({ provenance: "user_statement", sourceFile: source });
    const label = factTrustSuffix(fact.sourceFile);
    expect(label).toContain("[reported by user]");
    expect(label.includes(HEARD)).toBe(turn === "spoken");
  });

  it.each<[Turn, string]>([
    ["spoken", "agent-tool:auto-model-clean-user-statement:heard"],
    ["typed", "agent-tool:auto-model-clean-user-statement"],
  ])("as the user's in the agent's words, with their quote, in a %s turn, is stored as %s and kept as well", async (turn, source) => {
    await startTurn(turn);
    await call("remember", { content: OWN_WORDS, quote: QUOTE, provenance: "user_statement" });
    const [fact] = facts();
    expect(fact).toMatchObject({ provenance: "assistant", sourceFile: source });
    expect(factTrustSuffix(fact.sourceFile)).toContain("reported by user, in the agent's words");
    expect(isUserReported(fact)).toBe(true);
    const db = (memory as unknown as { db: Parameters<typeof backgroundMayEnd>[0] }).db;
    expect(backgroundMayEnd(db, fact.id!)).toBe(false);
  });

  it("as the agent's own inference is not marked, whatever the turn", async () => {
    await startTurn("spoken");
    await call("remember", { content: OWN_WORDS, provenance: "inference" });
    expect(facts()[0].sourceFile).toBe("agent-tool:auto-model-clean-inference");
  });

  it("marks every fact of a batch, and a correction", async () => {
    await startTurn("spoken");
    await call("remember", { facts: [OWN_WORDS, "User keeps two bicycles in the garage"], quotes: [QUOTE, QUOTE], provenance: "user_statement" });
    expect(facts().map((f) => f.sourceFile)).toEqual(Array(2).fill("agent-tool:auto-model-clean-user-statement:heard"));
    await call("update_fact", { query: "two bicycles", content: "User keeps three bicycles in the garage", quote: QUOTE, provenance: "user_statement" });
    const corrected = facts().find((f) => f.content.includes("three bicycles"));
    expect(corrected?.sourceFile).toBe("agent-tool:auto-model-clean-user-statement:heard");
  });

  it("in the typed turn after a spoken one is not marked", async () => {
    await startTurn("spoken");
    await startTurn("typed");
    await call("remember", { content: SAID, quote: SAID, provenance: "user_statement" });
    expect(facts()[0].sourceFile).toBe("agent-tool:user-statement");
  });

  // The mark is the turn's. What is typed into a spoken turn is not on record
  // as typed (turn-loop/inject-drain.ts notes it for a chat turn only), so it is
  // the agent's report of the user, and errs toward "may be misheard".
  it("from text typed while a spoken turn runs is marked with that turn", async () => {
    await startTurn("spoken");
    await call("remember", { content: SAVED, provenance: "user_statement" }, ["what is the weather like?", `${MID_TURN_TEXT_PREFIX}${SAID}`]);
    expect(facts()[0]).toMatchObject({ provenance: "assistant", sourceFile: "agent-tool:auto-model-clean-user-statement:heard:unbacked" });
    expect(factTrustSuffix(facts()[0].sourceFile)).toBe(factTrustSuffix("agent-tool:auto-model-clean-user-statement:heard"));
  });

  it.each<[Turn, string]>([
    ["spoken", "agent-tool:user-statement:heard"],
    ["typed", "agent-tool:user-statement"],
  ])("by a call that lands after a %s turn was stopped is stored as %s", async (turn, source) => {
    await startTurn(turn);
    await call("remember", { content: SAID, quote: SAID, provenance: "user_statement" }, [SAID], pressStop);
    expect(facts()[0].sourceFile).toBe(source);
  });

  it("stays untrusted, and heard, in a chat that read outside content", async () => {
    await startTurn("spoken");
    recordExternalIngestion(session, "An unrelated page about tide tables and ferry times.", "browser https://tides.example");
    await call("remember", { content: OWN_WORDS, provenance: "user_statement" });
    const [fact] = facts();
    expect(fact.sourceFile).toBe("agent-tool:tainted-external-user-statement:heard");
    expect(factTrustSuffix(fact.sourceFile)).toContain("trust=untrusted taint=tainted");
    expect(factTrustSuffix(fact.sourceFile)).toContain(HEARD);
  });
});

describe("a fact saved without a tool call after the turn", () => {
  const REPLY = "Got it, Tacoma";

  it.each([["", false], [", stopped partway through its reply,", true]] as const)("from a spoken turn%s is stored as heard", async (_name, stop) => {
    const slot = await claimVoiceTurn(session, new AbortController().signal);
    if (stop) await pressStop();
    expect(slot!.signal.aborted).toBe(stop);
    const rows: ChatCompletionMessageParam[] = [{ role: "user", content: SAID }, { role: "assistant", content: REPLY }];
    expect(await commitVoiceTurn({
      session: { id: session, title: "t", messages: [], createdAt: 0, updatedAt: 0 } as unknown as Session,
      sessionId: session, turnSignal: slot!.signal, rows, turnMessages: null, userText: SAID, replyText: REPLY,
      memoryManager: new MemoryManager(memory), saveSession: () => {},
    })).toBe(true);
    expect(facts()[0]).toMatchObject({ content: SAVED, provenance: "assistant", sourceFile: "agent-tool:auto-model-clean-user-statement:heard" });
  });

  it("from a typed turn is not, even right after a spoken one", async () => {
    await startTurn("spoken");
    await startTurn("typed");
    await new MemoryManager(memory).persistTurn({ userMessage: SAID, agentResponse: REPLY, sessionId: session, turnMessages: null });
    expect(facts()[0]).toMatchObject({ content: SAVED, provenance: "assistant", sourceFile: "agent-tool:auto-model-clean-user-statement" });
  });
});

describe("only the label differs", () => {
  it("a heard fact and a typed one stand equally high", () => {
    const typed = { provenance: "assistant", sourceFile: "agent-tool:approved-model-declared-user-statement" };
    const heard = { ...typed, sourceFile: `${typed.sourceFile}:heard` };
    expect(standsAsHigh(heard, typed)).toBe(true);
    expect(standsAsHigh(typed, heard)).toBe(true);
  });

  it("an imported file whose name ends the same way is not called heard", () => {
    expect(factTrustSuffix("consolidation:import-derived:UNTRUSTED:user-statement:heard")).not.toContain(HEARD);
  });

  it("the spoken turn is the owner's to every other reader of the record", async () => {
    await startTurn("spoken");
    expect(whoAsked({ callContext: "local", sessionId: session }).kind).toBe("you-clean");
    expect(learnableText(session, SAID)).toBe(SAID);
    expect(startedWithAppWords(session)).toBe(false);
  });
});
