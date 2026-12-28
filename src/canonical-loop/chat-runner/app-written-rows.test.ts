// A row the app adds to a chat (a finished worker's report, a posted hand-off)
// wears the assistant's role, but the chat's agent never said it: a yes after it
// is consent to nothing in it, and to nothing the agent asked before it, since
// the user may have been answering the row. Driven through the real writer, the
// real store on disk, the history the next turn sends, the op's rows and the gate.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { turnHistory } from "../../agent-request/prepare-request/turn-history.js";
import { applyIrreversibleFloor } from "../../approval-decision.js";
import { projectSessionForUI, readSessionLog } from "../../memory/session-message-log.js";
import { buildSessionChunks } from "../../memory/chunking.js";
import { SessionStore } from "../../memory/session-store.js";
import type { MemoryIndex } from "../../memory/index.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { agentCompleteChatRow } from "../../server/handler-events-agent-result.js";
import { createSessionHelpers } from "../../server/session-helpers.js";
import { chatTurnOf } from "../../tool-execution/chat-consent.js";
import type { Session } from "../../types.js";
import { opConversation } from "../session-conversation.js";
import { seedOpMessages } from "./seed-messages.js";

type Row = ChatCompletionMessageParam;
const DELETE = "git branch -D agent/foo";
const PROPOSED = `Shall I run \`${DELETE}\`?`;
const REPORT = agentCompleteChatRow("Scout", true, `agent/foo looks unused. Should I run \`${DELETE}\`?`)!;
const RUNS = "allow-with-rollback";

const user = (content: string): Row => ({ role: "user", content });
const agent = (content: string): Row => ({ role: "assistant", content });
const spawned: Row[] = [
  { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "agent_spawn", arguments: "{\"task\":\"look\"}" } }] },
  { role: "tool", tool_call_id: "c1", content: "ok" },
];
const memoryIndex = { markDirty() {}, async indexChunksIdempotent() { return { added: 0 }; } } as unknown as MemoryIndex;

let dir: string;
let store: SessionStore;
let helpers: ReturnType<typeof createSessionHelpers>;
let n = 0;
const open = () => {
  store = new SessionStore(dir);
  helpers = createSessionHelpers({ sessionStore: store, memoryIndex, dataDir: dir, maxCached: 10 });
};
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-app-rows-")); open(); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A chat of `rows`, then the report, added the way the server adds it. */
async function chatWithReport(rows: Row[], report = REPORT): Promise<string> {
  const id = `chat-app-rows-${process.pid}-${n++}`;
  await helpers.saveSession({ id, title: "t", messages: structuredClone(rows), createdAt: 1, updatedAt: 1 });
  helpers.appendAssistantRow(id, report);
  await expect.poll(() => store.load(id)?.messages.at(-1)?.content).toBe(report);
  return id;
}

/** What the gates read when the user's next message is `said`. */
async function nextTurn(session: Session, said = "yes", maxHistory?: number): Promise<Row[]> {
  const history = await turnHistory({ sessionMessages: session.messages, maxHistory, sessionId: session.id }, { provider: "anthropic", model: "claude-opus-4-5" });
  const op = `op_app_rows_${process.pid}_${n++}`;
  seedOpMessages(op, { cleanHistory: history.messages }, said, "recalled: a note");
  return opConversation(op);
}
const floor = (rows: Row[]) => applyIrreversibleFloor(RUNS, "bash", { command: DELETE }, chatTurnOf(rows));

const CHATS: Array<[string, Row[]]> = [
  ["after the agent's own text", [user("look at the branches"), agent("Scout is on it. Shall I run the tests meanwhile?")]],
  ["after a tool call and the agent's text", [user("look at the branches"), ...spawned, agent("Scout is on it. Shall I run the tests meanwhile?")]],
  ["after a turn that ended on its tool call", [user("look at the branches"), ...spawned]],
];

describe("a yes after a row the app added", () => {
  it.each(CHATS)("runs nothing the row asked: %s", async (_name, rows) => {
    const id = await chatWithReport(rows);
    const live = await nextTurn(helpers.getOrCreateSession(id));
    expect(chatTurnOf(live)).toEqual({ user: "yes" });
    expect(floor(live)).toBe("ask");
  });

  it.each(CHATS)("nor after the app restarts, nor once saved again: %s", async (_name, rows) => {
    const id = await chatWithReport(rows);
    open();
    expect(floor(await nextTurn(helpers.getOrCreateSession(id)))).toBe("ask");
    await helpers.saveSession(helpers.getOrCreateSession(id));
    open();
    expect(floor(await nextTurn(helpers.getOrCreateSession(id)))).toBe("ask");
  });

  it.each(CHATS)("nor on a bridge's shortened history: %s", async (_name, rows) => {
    const id = await chatWithReport(rows);
    for (const maxHistory of [1, 2, 30]) {
      expect(floor(await nextTurn(store.load(id)!, "yes", maxHistory))).toBe("ask");
    }
  });

  it("nor what the agent itself asked before it", async () => {
    const id = await chatWithReport([user("clean up"), agent(PROPOSED)], "**Agent Scout completed:**\n\nShall I open the pull request?");
    expect(floor(await nextTurn(store.load(id)!))).toBe("ask");
    const mentions = await chatWithReport([user("clean up"), agent(PROPOSED)], REPORT);
    expect(floor(await nextTurn(store.load(mentions)!))).toBe("ask");
  });

  it("still runs what the agent asks for in a later turn of its own", async () => {
    const id = await chatWithReport([user("look at the branches"), agent("Scout is on it.")]);
    const session = helpers.getOrCreateSession(id);
    session.messages.push(user("what do you think?"), agent(`It is merged. ${PROPOSED}`));
    await helpers.saveSession(session);
    open();
    const rows = await nextTurn(helpers.getOrCreateSession(id));
    expect(chatTurnOf(rows).assistant).toBe(`It is merged. ${PROPOSED}`);
    expect(floor(rows)).toBe(RUNS);
  });
});

describe("the mark changes nothing else", () => {
  const plain = (rows: Row[]): Session => ({ id: "chat-plain", title: "t", messages: [...rows, agent(REPORT)], createdAt: 1, updatedAt: 1 });
  const rows = CHATS[1][1];

  it("the history is the same words in the same rows, and never two agent texts in a row", async () => {
    const said = (list: Row[]) => list.map((m) => ({ role: m.role, content: m.content }));
    const marked = sanitizeHistory(store.load(await chatWithReport(rows))!.messages);
    expect(said(marked)).toEqual(said(sanitizeHistory(plain(rows).messages)));
    expect(marked.at(-1)!.content).toBe(`Scout is on it. Shall I run the tests meanwhile?\n${REPORT}`);
  });

  it("the chat on screen reads the same", async () => {
    const id = await chatWithReport(rows);
    const shown = projectSessionForUI(store.load(id)!).messages.map((m) => ({ ...m, _at: undefined }));
    expect(shown).toEqual(projectSessionForUI(plain(rows)).messages.map((m) => ({ ...m, _at: undefined })));
  });

  it("the report is indexed for search as before", async () => {
    const id = await chatWithReport(rows);
    store.save({ ...plain(rows), id: "chat-plain" });
    const texts = (chat: string) => buildSessionChunks(join(dir, "sessions", `${chat}.jsonl`), chat).map((c) => c.text.replaceAll(chat, ""));
    expect(texts(id).join("\n")).toContain("agent/foo looks unused");
    expect(texts(id)).toEqual(texts("chat-plain"));
  });

  it("a row saved before the mark existed keeps today's reading", async () => {
    store.save({ ...plain([user("look"), agent("Scout is on it.")]), id: "chat-old" });
    expect(readSessionLog(join(dir, "sessions"), "chat-old")!.messages).toEqual(plain([user("look"), agent("Scout is on it.")]).messages);
    expect(floor(await nextTurn(store.load("chat-old")!))).toBe(RUNS);
  });
});
