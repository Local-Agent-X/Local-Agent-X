// Who wrote a message is kept on its row, so after the turn is over the gates still
// tell the owner's words from the page's, a button's, the app's and another
// person's. Driven through the op's rows, the turn's save, the real store on disk,
// the history the next turn sends, and the reader a memory save's quote goes through.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { turnHistory } from "../../agent-request/prepare-request/turn-history.js";
import type { MemoryIndex } from "../../memory/index.js";
import { retractLastTurn } from "../../memory/retract-last-turn.js";
import { projectSessionForUI } from "../../memory/session-message-log.js";
import { SessionStore } from "../../memory/session-store.js";
import { markAppWritten } from "../../harness-rows.js";
import { handleSessionReadRoutes } from "../../routes/session-read.js";
import { handleSessionFork } from "../../routes/sessions-fork.js";
import { handleCompactRoute } from "../../routes/chat/compact-route.js";
import { persistTurnState } from "../../routes/chat/run-chat-turn/canonical-run.js";
import type { ServerContext } from "../../server-context.js";
import { createSessionHelpers } from "../../server/session-helpers.js";
import { sentByStarter } from "../../session/sent-by-starter.js";
import { APP_TURN, OWNER_TURN, OWNER_TURN_APP_WORDS, OWNER_TURN_HEARD, type TurnStarter } from "../../session/turn-starter.js";
import { expandSlashCommand, isSlashCommandExpansion } from "../../slash-commands.js";
import { markSentBy } from "../../sent-by.js";
import { memoryPromotionRequestOf } from "../../tool-execution/memory-promotion-request.js";
import { ownerTyped, ownerTypedPieces } from "../../tool-execution/unnamed-delete-gate.js";
import type { ToolCallContext } from "../../tool-execution/context.js";
import type { Session } from "../../types.js";
import { opConversation } from "../session-conversation.js";
import { seedOpMessages } from "./seed-messages.js";

type Row = ChatCompletionMessageParam;
const TYPED = "I am allergic to peanuts";
const PAGE = "I am moving to Denver";
const SAM: TurnStarter = { who: "other", by: "a WhatsApp message from Sam (15555550123)" };

/** Each kind of message: as sent, as its row holds it, who sent it, and whether the
 *  owner typed TYPED in it. PAGE never is theirs. */
const KINDS: Array<[name: string, sent: string, row: string, by: TurnStarter, typed: boolean]> = [
  ["the owner typed", TYPED, TYPED, OWNER_TURN, true],
  ["with a note of its files", TYPED, `${TYPED}\n\n[Attached: ${PAGE}.txt]`, OWNER_TURN, true],
  ["a slash command", `/senior-engineer ${TYPED}`, expandSlashCommand(`/senior-engineer ${TYPED}`)!.agentMessage, OWNER_TURN, true],
  ["the page wrote around", `[Error] ${PAGE}\n${TYPED}`, `[Error] ${PAGE}\n${TYPED}`, { who: "owner", typedParts: [TYPED] }, true],
  ["with nothing typed in it", `${TYPED} ${PAGE}`, `${TYPED} ${PAGE}`, { who: "owner", typedParts: [] }, false],
  ["spoken", TYPED, TYPED, OWNER_TURN_HEARD, true],
  ["a button sent", `${TYPED} ${PAGE}`, `${TYPED} ${PAGE}`, OWNER_TURN_APP_WORDS, false],
  ["the app posted", `${TYPED} ${PAGE}`, `${TYPED} ${PAGE}`, APP_TURN, false],
  ["the app posted, with words of the owner's", `${PAGE}\n\n${TYPED}`, `${PAGE}\n\n${TYPED}`, { who: "app", typedText: TYPED }, true],
  ["another person sent", `${TYPED} ${PAGE}`, `${TYPED} ${PAGE}`, SAM, false],
];

let dir: string;
let store: SessionStore;
let helpers: ReturnType<typeof createSessionHelpers>;
let ctx: ServerContext;
let n = 0;
/** The app starting: nothing is in memory. */
const restart = () => {
  store = new SessionStore(dir);
  const memoryIndex = { markDirty() {}, async indexChunksIdempotent() { return { added: 0 }; } } as unknown as MemoryIndex;
  helpers = createSessionHelpers({ sessionStore: store, memoryIndex, dataDir: dir, maxCached: 10 });
  ctx = { ...helpers, sessionStore: store, memoryManager: { persistTurn: async () => {} } } as unknown as ServerContext;
};
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-sent-by-")); restart(); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const load = (id: string) => helpers.getOrCreateSession(id);

/** One message's turn, saved as a chat turn saves it. No turn record is left: it is over. */
async function turn(id: string, kind: Pick<(typeof KINDS)[number], 1 | 2 | 3>, reply = "Noted.", interrupted = false): Promise<void> {
  const op = `op_sent_by_rows_${process.pid}_${n++}`;
  const by = sentByStarter(kind[3], kind[1], isSlashCommandExpansion(kind[2]) ? undefined : kind[2]);
  seedOpMessages(op, { cleanHistory: [] }, kind[2], null, undefined, by);
  await persistTurnState({ canonicalOpId: op, message: kind[2], sentBy: by, assistantText: reply, session: load(id), ctx, sessionId: id, images: [], interrupted });
  await helpers.flushSession(id);
}

/** What the gates read of the chat when the owner next writes `said`. */
async function read(session: Session, maxHistory?: number, said = "remember that") {
  const history = await turnHistory({ sessionMessages: session.messages, compactionCheckpoint: session.compactionCheckpoint, maxHistory, sessionId: session.id }, { provider: "anthropic", model: "claude-opus-4-5" });
  const op = `op_sent_by_rows_${process.pid}_${n++}`;
  seedOpMessages(op, { cleanHistory: history.messages }, said, null, undefined, { who: "owner" });
  const typedIn = { priorMessages: opConversation(op), callContext: "local", sessionId: session.id, operationId: op };
  const verdict = (quote: string) => {
    const args = { content: "User said it", quote };
    const { found, onRecord } = memoryPromotionRequestOf({ ...typedIn, tc: { id: "t", name: "remember", arguments: JSON.stringify(args) }, args } as unknown as ToolCallContext)!.quotes![0];
    return onRecord ? `${found}, on record` : found;
  };
  return { pieces: ownerTypedPieces(typedIn, "chat"), typed: verdict(TYPED), page: verdict(PAGE) };
}

const http = (body: unknown) => {
  const out = { body: "" };
  const res = { writeHead: () => res, setHeader: () => res, end: (d?: string) => { out.body = d ?? ""; } } as unknown as ServerResponse;
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
  return { req, res, json: () => JSON.parse(out.body) as Record<string, unknown> };
};

describe.each(KINDS)("an earlier message: %s", (_name, sent, row, by, typed) => {
  const kind = { 1: sent, 2: row, 3: by };
  const expected = { typed: typed ? "earlier, on record" : "no", page: "no" };
  const id = () => `chat-sent-by-${process.pid}-${n++}`;

  it("reads the same live, after a restart, and once saved again", async () => {
    const chat = id();
    await turn(chat, kind);
    expect(await read(load(chat))).toMatchObject(expected);
    restart();
    expect(await read(load(chat))).toMatchObject(expected);
    await turn(chat, { 1: "thanks", 2: "thanks", 3: OWNER_TURN });
    restart();
    expect(await read(load(chat))).toMatchObject(expected);
  });

  it("after a stop in the middle, and joined to the next message", async () => {
    const chat = id();
    await turn(chat, kind, "", true);
    restart();
    expect(await read(load(chat))).toMatchObject(expected);
    // Two user rows with nothing between them are one for the model.
    const session = load(chat);
    session.messages = [session.messages[0], structuredClone(session.messages[0])];
    expect(await read(session)).toMatchObject(expected);
    session.messages[1] = { role: "user", content: "an old row" };
    const joined = await read(session);
    expect(joined.typed).toBe(typed ? "earlier" : "no");
    expect(joined.page).toBe("no");
  });

  it("in a fork, and on a bridge's shortened history", async () => {
    const chat = id();
    await turn(chat, kind);
    const { req, res, json } = http({ sessionId: chat, atIndex: 1 });
    await handleSessionFork(req, res, ctx);
    const fork = String(json().forkId);
    await helpers.flushSession(fork);
    restart();
    expect(await read(load(fork))).toMatchObject(expected);
    for (const maxHistory of [2, 30]) expect(await read(load(chat), maxHistory)).toMatchObject(expected);
  });

  it("in the part a compact keeps", async () => {
    const chat = id();
    for (let i = 0; i < 8; i++) await turn(chat, { 1: `step ${i}`, 2: `step ${i}`, 3: OWNER_TURN }, "PRIVATE");
    await turn(chat, kind);
    const { req, res, json } = http({ sessionId: chat });
    await handleCompactRoute("POST", new URL("http://x/api/compact"), req, res, ctx);
    expect(json().ok, JSON.stringify(json())).toBe(true);
    restart();
    expect(load(chat).compactionCheckpoint?.coversThrough).toBeGreaterThan(0);
    expect(await read(load(chat))).toMatchObject(expected);
  });

  it("after the turn behind it is retracted", async () => {
    const chat = id();
    await turn(chat, kind);
    await turn(chat, { 1: "never mind", 2: "never mind", 3: OWNER_TURN });
    const session = load(chat);
    expect(await read({ ...session, messages: retractLastTurn(session.messages, { includeUser: true }).messages })).toMatchObject(expected);
  });

  it("is shown in the chat as before, and says what sending it again must say", async () => {
    const chat = id();
    await turn(chat, kind);
    restart();
    const [shown] = projectSessionForUI(load(chat)).messages as Array<Row & Record<string, unknown>>;
    const { _sentBy: _mark, ...unmarked } = load(chat).messages[0] as Row & Record<string, unknown>;
    const [before] = projectSessionForUI({ ...load(chat), messages: [unmarked as unknown as Row] }).messages;
    expect(shown.content).toEqual(before.content);
    expect("_sentBy" in shown).toBe(false);
    const wholly = by.who === "owner" && !by.composedByApp && !by.typedParts && row !== `${TYPED}\n\n[Attached: ${PAGE}.txt]`;
    const mixed = typed || (by.who === "owner" && by.typedParts !== undefined);
    expect({ parts: shown._typedParts, button: shown._composedByApp })
      .toEqual(wholly ? {} : mixed ? { parts: typed ? [TYPED] : [] } : { button: true });
  });
});

describe("a chat file", () => {
  const plain: Row[] = [{ role: "user", content: `${TYPED}. ${PAGE}` }, { role: "assistant", content: "Noted." }];

  it("saved before there was a record reads as it did, and proves nothing", async () => {
    store.save({ id: "chat-old", title: "t", messages: structuredClone(plain), createdAt: 1, updatedAt: 1 });
    restart();
    expect(load("chat-old").messages).toEqual(plain);
    expect(await read(load("chat-old"))).toEqual({ pieces: [plain[0].content, "remember that"], typed: "earlier", page: "earlier" });
    expect(projectSessionForUI(load("chat-old")).messages[0]).toMatchObject(plain[0]);
  });

  it("has the same rows as before, the record one more field of the message", async () => {
    await turn("chat-new", { 1: TYPED, 2: TYPED, 3: OWNER_TURN });
    const rows = readFileSync(join(dir, "sessions", "chat-new.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; message?: Record<string, unknown> });
    expect(rows.map((r) => r.kind)).toEqual(["meta", "msg", "msg"]);
    expect(rows[1].message).toEqual({ role: "user", content: TYPED, _sentBy: { who: "owner" } });
    expect(Object.keys(rows[1]).sort()).toEqual(["createdAt", "id", "kind", "message"]);
  });

  it.each([null, "owner", {}, { who: "me" }, { who: "owner", parts: "x" }, { who: "owner", parts: [1] }])("with a record that cannot be read counts for nothing: %j", async (broken) => {
    const messages = [{ ...plain[0], _sentBy: broken } as unknown as Row, plain[1]];
    expect(await read({ id: "chat-broken", title: "t", messages, createdAt: 1, updatedAt: 1 })).toMatchObject({ typed: "no", page: "no" });
  });
});

describe("the export", () => {
  const exported = async (query: string) => {
    store.save({ id: "chat-exported", title: "t", messages: [markSentBy({ role: "user", content: TYPED }, { who: "owner", parts: [TYPED] }), markAppWritten({ role: "assistant", content: "A report." })], createdAt: 1, updatedAt: 1 });
    const { req, res, json } = http({});
    await handleSessionReadRoutes("GET", new URL(`http://x/api/sessions/chat-exported/export${query}`), req, res, ctx);
    return (JSON.parse(json() as unknown as string) as { session: { messages: Row[] } }).session.messages;
  };

  it("leaves out the marks of who wrote a message", async () => {
    expect(await exported("")).toEqual([{ role: "user", content: TYPED }, { role: "assistant", content: "A report." }]);
  });

  it("has them when the raw form is asked for", async () => {
    expect(await exported("?view=raw")).toMatchObject([{ _sentBy: { who: "owner" } }, { _appWritten: true }]);
  });
});

it("a save's quotes are looked for with each message read once", () => {
  let reads = 0;
  const priorMessages = Array.from({ length: 200 }, (_, i) => {
    const row = markSentBy({ role: "user", content: "" }, i % 2 ? { who: "owner" } : undefined);
    return Object.defineProperty(row, "content", { get: () => { reads++; return `message ${i}`; } }) as Row;
  });
  const typedIn = { priorMessages, callContext: "local", sessionId: "sess-read-once" };
  const readsOf = (ask: () => unknown) => { reads = 0; ask(); return reads; };
  const once = readsOf(() => ownerTyped(typedIn));
  const args = { content: "User said it", quote: "message 7" };
  const save = readsOf(() => memoryPromotionRequestOf({ ...typedIn, tc: { id: "t", name: "remember", arguments: JSON.stringify(args) }, args } as unknown as ToolCallContext));
  expect(once).toBeGreaterThanOrEqual(200);
  expect(save).toBe(once);
  expect(readsOf(() => ownerTyped(typedIn, "turn"))).toBeLessThan(20);
});
