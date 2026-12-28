/**
 * A save carries the user's label only when it is, word for word, what the owner
 * typed, as the quote it gives. A row in the user's role is not enough: the harness, the app
 * and other people write such rows too, and a dream's prompt quotes whole
 * transcripts, the assistant's lines included.
 *
 * The approval phase, the turn record, the remember tool and the store are the
 * real ones; each case reads the label off the stored fact.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { CallContext } from "../tool-execution/context.js";
import type { SecurityLayer } from "../security/index.js";
import type { TurnStarter } from "../session/turn-starter.js";
import type { SessionTranscript } from "./dream-review-marks.js";

const dataDir = mkdtempSync(join(tmpdir(), "lax-owner-typed-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;

const { createContext } = await import("../tool-execution/context.js");
const { requireApprovalPhase } = await import("../tool-execution/require-approval.js");
const { clearSessionProfile, setSessionProfile } = await import("../autonomy/profile-store.js");
const { getTurnRegistry, releaseTurn } = await import("../session/turn-lock.js");
const { APP_TURN, OWNER_TURN, OWNER_TURN_APP_WORDS, noteTypedMidTurn, recordTurnStarter, takeTypedMidTurn } = await import("../session/turn-starter.js");
const { markHarnessRow } = await import("../harness-rows.js");
const { sentByStarter } = await import("../session/sent-by-starter.js");
const { markSentBy } = await import("../sent-by.js");
const { expandSlashCommand } = await import("../slash-commands.js");
const { assignedMessage } = await import("../session/assigned-turn.js");
const { buildDreamPromptForBatch } = await import("./dream.js");
const { MemoryIndex } = await import("./index.js");
const { createFactsTools } = await import("./tools/facts.js");

const SAID = "I moved to Tacoma and work nights at the harbor";
const user = (content: string): ChatCompletionMessageParam => ({ role: "user", content });
const agent = (content: string): ChatCompletionMessageParam => ({ role: "assistant", content });

let dir: string;
let memory: InstanceType<typeof MemoryIndex>;
let session: string;
let seq = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-owner-typed-memory-"));
  memory = new MemoryIndex(dir, { minScore: -1 });
  session = `owner-typed-${seq++}`;
  setSessionProfile(session, "Power");
});

afterEach(() => {
  releaseTurn(session);
  takeTypedMidTurn(`op-${session}`);
  clearSessionProfile(session);
  memory.close();
  rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

/** Whose words the stored fact is kept as, for a `remember` call made with
 *  these rows before it. The save itself always goes through. */
async function labelOf(
  rows: ChatCompletionMessageParam[],
  turn: { startedBy?: TurnStarter; callContext?: CallContext; runId?: string; typedMidRun?: string[]; spoken?: true } = {},
): Promise<"user" | "model"> {
  if (turn.startedBy) {
    expect(getTurnRegistry().acquireTurn(session, new AbortController(), "chat")).toBe(true);
    recordTurnStarter(session, turn.startedBy);
  }
  // As the running turn records them (turn-loop/inject-drain.ts).
  for (const text of turn.typedMidRun ?? []) noteTypedMidTurn(`op-${session}`, text);
  const args: Record<string, unknown> = { content: SAID, quote: SAID, provenance: "inference", _sessionId: session };
  const ctx = createContext({
    tc: { id: `tc-${session}`, name: "remember", arguments: JSON.stringify(args) },
    toolMap: new Map(), security: {} as SecurityLayer, sessionId: session,
    callContext: turn.callContext ?? "local", runId: turn.runId, operationId: `op-${session}`, priorMessages: rows,
  });
  ctx.args = args;
  expect((await requireApprovalPhase(ctx)).kind).toBe("continue");
  const saved = await createFactsTools(memory).find((t) => t.name === "remember")!.execute(args);
  expect(saved.isError, saved.content).toBeFalsy();
  const [fact] = memory.recallByKind("observation");
  expect(fact.content).toContain("Tacoma");
  expect(fact.sourceFile === (turn.spoken ? "agent-tool:user-statement:heard" : "agent-tool:user-statement")).toBe(fact.provenance === "user_statement");
  return fact.provenance === "user_statement" ? "user" : "model";
}

describe("a turn the owner typed", () => {
  it("gives a save its words back the user's label", async () => {
    expect(await labelOf([user(SAID)], { startedBy: OWNER_TURN })).toBe("user");
  });

  // A spoken turn is recorded as the owner's (server/voice-turn-guard.ts
  // claimVoiceTurn) and its row is the transcript, so it reads the same, and the
  // stored source says it was heard.
  it("counts a spoken turn's transcript", async () => {
    const { claimVoiceTurn } = await import("../server/voice-turn-guard.js");
    const slot = await claimVoiceTurn(session, new AbortController().signal);
    expect(slot).not.toBeNull();
    expect(await labelOf([user(SAID)], { spoken: true })).toBe("user");
  });

  it("is still read when the harness added rows after the message", async () => {
    const rows = [user(SAID), markHarnessRow(user("Recalled for this turn: the user keeps bees."), "recall"), agent("Noted."), markHarnessRow(user("Finish the save."), "nudge")];
    expect(await labelOf(rows, { startedBy: OWNER_TURN })).toBe("user");
  });

  it("counts what they wrote after a slash command, and not the protocol's text", async () => {
    const expanded = expandSlashCommand(`/senior-engineer ${SAID}`)!.agentMessage;
    expect(await labelOf([user(expanded)], { startedBy: OWNER_TURN })).toBe("user");
  });

  it("is only the current one: an older message does not back this turn's save", async () => {
    expect(await labelOf([user(SAID), agent("Noted."), user("what is the weather like?")], { startedBy: OWNER_TURN })).toBe("model");
  });
});

describe("a user-role row the owner did not write leaves the save under the model's label", () => {
  it("a dream's prompt, which quotes whole transcripts", async () => {
    const transcript: SessionTranscript = {
      sessionId: "s1", title: "Moving", date: undefined, earlier: [], approxTokens: 10,
      pairs: [{ role: "user", content: "hello" }, { role: "assistant", content: `So: ${SAID}?` }],
      mark: { mtime: 1, messages: 2, lastHash: "h" },
    };
    const prompt = buildDreamPromptForBatch([transcript], 0, 1);
    expect(prompt).toContain(SAID);
    expect(await labelOf([user(prompt)], { callContext: "delegated" })).toBe("model");
  });

  it.each<[string, { callContext?: CallContext; runId?: string }]>([
    ["a scheduled job's prompt", { callContext: "cron" }],
    ["the task another agent gave a worker", { callContext: "delegated", runId: "agent-1" }],
    ["a call that is a run of its own", { runId: "mcp-1" }],
  ])("%s", async (_name, turn) => {
    expect(await labelOf([user(SAID)], turn)).toBe("model");
  });

  it.each(["nudge", "recall", "digest", "completion", "context", "cutoff", "search"] as const)("a turn opened by a harness row (%s)", async (kind) => {
    expect(await labelOf([markHarnessRow(user(SAID), kind)], { startedBy: OWNER_TURN })).toBe("model");
  });

  it("a message the app posted", async () => {
    expect(await labelOf([user(SAID)], { startedBy: APP_TURN })).toBe("model");
  });

  it("a turn the harness opened in a chat where the owner said it earlier", async () => {
    const rows = [user(SAID), agent("Noted."), markHarnessRow(user("The background task ended."), "completion")];
    expect(await labelOf(rows, { startedBy: APP_TURN })).toBe("model");
  });

  it("a message the page wrote and the owner sent with a button", async () => {
    expect(await labelOf([user(SAID)], { startedBy: OWNER_TURN_APP_WORDS })).toBe("model");
  });

  it("a message another person sent over a bridge", async () => {
    expect(await labelOf([user(SAID)], { startedBy: { who: "other", by: "a WhatsApp message from Sam (15555550123)" } })).toBe("model");
  });

  it("the instructions a slash command loads", async () => {
    const expanded = expandSlashCommand("/senior-engineer look at the auth module")!.agentMessage;
    const withFact = expanded.replace("methodology\n\n", `methodology\n\n${SAID}\n\n`);
    expect(withFact).toContain(SAID);
    expect(await labelOf([user(withFact)], { startedBy: OWNER_TURN })).toBe("model");
  });

  it("text a client marked as pasted", async () => {
    expect(await labelOf([user(`what does this say? <pasted_content id="1">${SAID}</pasted_content>`)], { startedBy: OWNER_TURN })).toBe("model");
  });
});

describe("a message the app posted that holds something the owner typed", () => {
  it("counts the part they typed, and only that part", async () => {
    const rows = [user(`(Sent by the app, not typed by the user.) Two messages waited.\n\n${SAID}`)];
    expect(await labelOf(rows, { startedBy: { who: "app", typedText: SAID } })).toBe("user");
  });

  it("does not count the app's part", async () => {
    expect(await labelOf([user(`${SAID}\n\nyes please`)], { startedBy: { who: "app", typedText: "yes please" } })).toBe("model");
  });
});

const SAM: TurnStarter = { who: "other", by: "a WhatsApp message from Sam (15555550123)" };
const OPENED_BY_OTHERS: Array<[string, TurnStarter]> = [
  ["the app", APP_TURN],
  ["the app, with something the owner typed before", { who: "app", typedText: "how is it going?" }],
  ["a button whose words the page wrote", OWNER_TURN_APP_WORDS],
  ["another person on a bridge", SAM],
];

describe("while a turn the owner's words did not open is running", () => {
  // The app records what the owner types into a running turn by that turn's op.
  // Only the owner's own screens reach that record, so it holds whoever opened
  // the turn; the opener's own text still counts for nothing.
  it.each(OPENED_BY_OTHERS)("what the owner types counts: opened by %s", async (_name, startedBy) => {
    const rows = [user("The background task ended."), agent("Looking."), user(SAID)];
    expect(await labelOf(rows, { startedBy, typedMidRun: [SAID] })).toBe("user");
  });

  it.each(OPENED_BY_OTHERS)("the opener's text does not, once the owner typed something: opened by %s", async (_name, startedBy) => {
    const rows = [user(SAID), agent("Looking."), user("thanks")];
    expect(await labelOf(rows, { startedBy, typedMidRun: ["thanks"] })).toBe("model");
  });

  it.each(OPENED_BY_OTHERS)("a button's message sent then does not: opened by %s", async (_name, startedBy) => {
    expect(await labelOf([user("The background task ended."), agent("Looking."), user(SAID)], { startedBy })).toBe("model");
  });
});

it("in the owner's own turn, a button's message sent after they typed does not count", async () => {
  const rows = [user("start"), agent("On it."), user("thanks"), markSentBy(user(SAID), sentByStarter(OWNER_TURN_APP_WORDS, SAID))];
  expect(await labelOf(rows, { startedBy: OWNER_TURN, typedMidRun: ["thanks"] })).toBe("model");
});

// A task another chat hands to a chat that is already running, or a button's message
// sent then, joins the owner's turn as a user row, and the row says who wrote it, as
// the running turn writes it (turn-loop/inject-drain.ts).
it("a button's message sent into the owner's running turn is not the owner's words", async () => {
  expect(await labelOf([user("start on the auth module"), agent("On it."), markSentBy(user(SAID), sentByStarter(OWNER_TURN_APP_WORDS, SAID))], { startedBy: OWNER_TURN })).toBe("model");
});

it("a task another chat added to the owner's running turn is not the owner's words", async () => {
  const task = assignedMessage({ originName: "Planning", task: SAID });
  expect(await labelOf([user("start on the auth module"), agent("On it."), markSentBy(user(task), sentByStarter(APP_TURN, task))], { startedBy: OWNER_TURN })).toBe("model");
});
