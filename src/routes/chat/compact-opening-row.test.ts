// The system row a chat opens on is the model's only copy of what came before:
// a handoff brief, a continued chat's summary, or an earlier /api/compact one.
// Folding the chat, compacting it or continuing it must not lose what the row
// says, and must leave the chat small. Only the model call is stubbed.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

const model = vi.hoisted(() => ({ prompts: [] as string[], reply: null as string | null, delayMs: 0 }));
vi.mock("../../classifiers/classify-with-llm.js", () => ({
  classifyWithLLM: async (o: { userPrompt: string }) => {
    model.prompts.push(o.userPrompt);
    if (model.delayMs) await new Promise((r) => setTimeout(r, model.delayMs));
    return model.reply;
  },
}));

import { getRuntimeConfig } from "../../config.js";
import { checkpointedHistory } from "../../context-manager/checkpoint-history.js";
import { buildSummaryTranscript } from "../../context-manager/compaction.js";
import { conversationBudgetShare } from "../../context-manager/compaction-policy.js";
import { LOCAL_SUMMARY_BUDGET } from "../../context-manager/summary-budget.js";
import { totalTokens } from "../../context-manager/token-estimation.js";
import { SessionStore } from "../../memory/session-store.js";
import { SecurityLayer } from "../../security/layer/index.js";
import type { ServerContext } from "../../server-context.js";
import { settleCompaction } from "../../session/compaction-hold.js";
import { acquireTurn, releaseTurn } from "../../session/turn-lock.js";
import type { Session } from "../../types.js";
import { handleSessionFork } from "../sessions-fork.js";
import { appendTurnToSession } from "./append-turn.js";
import { handleCompactRoute } from "./compact-route.js";
import { handleContinueInNewChatRoute } from "./continue-in-new-chat-route.js";

type Row = ChatCompletionMessageParam;
type Checkpoint = NonNullable<Session["compactionCheckpoint"]>;

const SUMMARY = "DECISIONS:\n- blue tiles in the kitchen";
const MIDDLE = "KEEP: never touch the billing table";
const EARLY = "KEEP: the port is 4100";
const LATE = "KEEP: ask before any deploy";
const LARGE_WINDOW = 949_000;

const replyWith = (reply: string | null) => { model.reply = reply; };
/** A brief as routes/sessions-fork.ts writes the row, its file on disk. */
function brief(chars: number, name: string, title = "x"): string {
  const half = `${name} goal and background. `.repeat(Math.ceil(chars / 2 / (name.length + 22)));
  const path = join(root, `${name}.md`);
  const text = `${EARLY}\n${half}${MIDDLE}. ${half}\n${LATE}\n`;
  writeFileSync(path, text);
  return `[HANDOFF from the chat "${title}" — the brief below is where this work stands; it is also at ${path}]\n${text}\n[END HANDOFF]`;
}
/** What a brief that was cut must still say. */
function expectCut(text: string, name: string, whole: string): void {
  expect(text).toContain(EARLY);
  expect(text).toContain(`${LATE}\n\n[END HANDOFF]`);
  expect(text).not.toContain(MIDDLE);
  const [note, left] = /\[(\d+) characters of this brief are left out here\.[^\n]*\]/.exec(text)!;
  expect(note).toContain(`The brief's file is ${join(root, `${name}.md`)}: read it`);
  const start = text.indexOf("[HANDOFF"), end = text.indexOf("[END HANDOFF]") + "[END HANDOFF]".length;
  expect(Number(left)).toBe(whole.length - (end - start - note.length - 2));
  expect(text.split("are left out here")).toHaveLength(2);
}
const continued = (body: string) => `[CONTINUED FROM AN EARLIER CHAT — its 40 messages, summarized]\n${body}\n[END OF SUMMARY — the conversation continues here]`;
const compacted = (body: string) => `[COMPACTED CONTEXT — 40 messages summarized]\n${body}\n[END COMPACTED CONTEXT — 20 recent messages follow]`;

const system = (content: string): Row => ({ role: "system", content });
const rows = (n: number, chars: number, tag = "m"): Row[] =>
  Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${tag}${i} ${"word ".repeat(chars / 5)}` }) as Row);
const systemTexts = (messages: Row[]) => messages.filter((m) => m.role === "system").map((m) => String(m.content));
const foldLine = (window: number) => Math.floor(window * conversationBudgetShare(window));

let root: string;
let store: SessionStore;
let ctx: ServerContext;
/** The app's session cache: a chat is one object until it is let go. */
let cache: Map<string, Session>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-opening-row-"));
  store = new SessionStore(join(root, "data"));
  ctx = {
    flushSession: async () => {},
    getOrCreateSession: (id: string): Session => {
      const session = cache.get(id) ?? store.load(id) ?? { id, title: "New Chat", messages: [], createdAt: 1, updatedAt: 1 };
      cache.set(id, session);
      return session;
    },
    saveSession: (s: Session) => { cache.set(s.id, s); store.save(s); },
    sessionStore: store,
    security: new SecurityLayer(getRuntimeConfig().workspace, "unrestricted"),
    projectStore: { list: () => [], findByName: () => undefined, create: (p: object) => ({ id: "proj-repo", ...p }) },
  } as unknown as ServerContext;
  cache = new Map();
  model.prompts = [];
  model.delayMs = 0;
  replyWith(SUMMARY);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function http(body: unknown) {
  const out = { body: "" };
  const res = { writeHead: () => res, setHeader: () => res, end: (d?: string) => { out.body = d ?? ""; } } as unknown as ServerResponse;
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {}, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
  return { req, res, json: () => JSON.parse(out.body) as Record<string, unknown> };
}

const save = (id: string, messages: Row[]) => ctx.saveSession({ id, title: "t", messages, createdAt: 1, updatedAt: 1 });
const onDisk = (id: string) => new SessionStore(join(root, "data")).load(id)!;
const stored = (id: string) => onDisk(id).messages;
const checkpointOf = (id: string) => onDisk(id).compactionCheckpoint!;

function say(id: string, turn: Row[]): void {
  const session = ctx.getOrCreateSession(id);
  appendTurnToSession(session, turn);
  store.save(session);
}

async function compact(id: string, context = ctx): Promise<Record<string, unknown>> {
  const { req, res, json } = http({ sessionId: id });
  await handleCompactRoute("POST", new URL("http://x/api/compact"), req, res, context);
  return json();
}

async function continueIn(from: string, to: string): Promise<Record<string, unknown>> {
  const { req, res, json } = http({ sessionId: from, newSessionId: to });
  await handleContinueInNewChatRoute("POST", new URL("http://x/api/compact/continue"), req, res, ctx);
  return json();
}

/** Twenty turns of a chat on one window: what each sent, and its model calls. */
async function twentyTurns(first: Row[], window: number, checkpoint?: Checkpoint) {
  let messages = first;
  const turns: Array<{ sent: Row[]; calls: number }> = [];
  for (let i = 0; i < 20; i++) {
    const before = model.prompts.length;
    const out = await checkpointedHistory([...messages, { role: "user", content: "next" }], { compactionCheckpoint: checkpoint }, window);
    checkpoint = out.newCheckpoint ?? checkpoint;
    turns.push({ sent: out.messages, calls: model.prompts.length - before });
    messages = [...messages, ...rows(2, 100, `t${i}-`)];
  }
  return turns;
}

describe("a long chat folded between messages", () => {
  it.each([{ chars: 1_200 }, { chars: 200_000 }])("sends a brief of $chars characters word for word in a window that has the room", async ({ chars }) => {
    const row = brief(chars, "plan");
    const out = await checkpointedHistory([system(row), ...rows(60, 40_000)], {}, LARGE_WINDOW);

    expect(out.newCheckpoint?.coversThrough).toBe(49); // the newest 12 rows fit the kept stretch (keptTailTokens)
    expect(systemTexts(out.messages)).toEqual([`[Earlier in this conversation]\n${row}\n\n${SUMMARY}`]);
    expect(totalTokens(out.messages)).toBeLessThanOrEqual(foldLine(LARGE_WINDOW));
    expect(model.prompts).toHaveLength(1);
  });

  const digest = (chars: number) => compacted(`${"the oldest things said. ".repeat(chars / 24)}\n${LATE}`);
  it.each([
    { what: "an 87k digest", window: 16_384, row: () => digest(87_000) },
    { what: "an 87k digest", window: 32_768, row: () => digest(87_000) },
    { what: "a 100 KB brief", window: 16_384, row: () => brief(100_000, "plan") },
    { what: "a 100 KB brief", window: 32_768, row: () => brief(100_000, "plan") },
    { what: "a 200 KB brief", window: 16_384, row: () => brief(200_000, "plan") },
    { what: "a 200 KB brief", window: 32_768, row: () => brief(200_000, "plan") },
  ])("folds $what once, with one call, on a $window window and stays under the line", async ({ window, row }) => {
    const text = row();
    const turns = await twentyTurns([system(text), ...rows(40, 1_000)], window);
    expect(turns.map((t) => t.calls)).toEqual([1, ...Array(19).fill(0)]);
    for (const { sent } of turns) expect(totalTokens(sent)).toBeLessThanOrEqual(foldLine(window));
    if (text.startsWith("[HANDOFF")) expectCut(systemTexts(turns[0].sent)[0], "plan", text);
    else expect(systemTexts(turns[0].sent)).toEqual([`[Earlier in this conversation]\n${SUMMARY}`]);
  });

  it("cuts a brief carried on a large window when the chat moves to a small one, and counts from the whole", async () => {
    const row = brief(200_000, "plan");
    const chat = [system(row), ...rows(60, 40_000)];
    const { newCheckpoint } = await checkpointedHistory(chat, {}, LARGE_WINDOW);
    const turns = await twentyTurns([...chat.slice(0, newCheckpoint!.coversThrough), ...rows(8, 100, "s")], 32_768, newCheckpoint);
    for (const { sent } of turns) expect(totalTokens(sent)).toBeLessThanOrEqual(foldLine(32_768));
    expect(turns.map((t) => t.calls)).toEqual([1, ...Array(19).fill(0)]);
    expectCut(systemTexts(turns[0].sent)[0], "plan", row);
  });

  it("says so when the file of a brief that was cut is gone", async () => {
    const row = brief(200_000, "plan");
    rmSync(join(root, "plan.md"));
    const { messages } = await checkpointedHistory([system(row), ...rows(20, 300)], {}, 32_768);
    expect(systemTexts(messages)[0]).toContain(`Its file, ${join(root, "plan.md")}, is no longer there.`);
  });

  it("gives the summarizer a brief there is little room to carry, cut the same way, and still names its file", async () => {
    const row = brief(200_000, "plan");
    const { messages } = await checkpointedHistory([system(row), ...rows(20, 1_400)], {}, 8_192);
    expectCut(model.prompts[0], "plan", row);
    expect(systemTexts(messages)[0]).toContain(`The brief's file is ${join(root, "plan.md")}: read it`);
    expect(systemTexts(messages)[0]).toContain(SUMMARY);
    expect(totalTokens(messages)).toBeLessThanOrEqual(foldLine(8_192));
    const transcript = buildSummaryTranscript([system(row), ...rows(200, 700)]);
    expectCut(transcript, "plan", row);
    // Past the budget only by the notes on omitted replies.
    expect(transcript.length).toBeLessThanOrEqual(LOCAL_SUMMARY_BUDGET.transcriptChars + 1_000);
  });

  it("gives the summarizer the newest part of an earlier summary too long to read, and says what is missing", async () => {
    await checkpointedHistory([system(digest(87_000)), ...rows(60, 40_000)], {}, LARGE_WINDOW);
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toMatch(/\[system\]: \[The first \d+ characters of this earlier summary are left out\.\]/);
    expect(model.prompts[0]).toContain(LATE);
  });

  it("gives the summarizer the whole of an earlier summary", async () => {
    const row = compacted(`${"- a rule kept from before\n".repeat(60)}- ${LATE}`);
    await checkpointedHistory([system(row), ...rows(60, 40_000)], {}, LARGE_WINDOW);
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toContain(`[system]: ${row}`);
  });

  it.each([{ window: 8_192, n: 140 }, { window: 32_768, n: 560 }])("folds small talk on a $window window with one call, and keeps what an earlier summary said", async ({ window, n }) => {
    replyWith("NOTHING_NOTABLE");
    for (const [said, kept] of [["NOTHING_NOTABLE", "NOTHING_NOTABLE"], [LATE, LATE]]) {
      const turns = await twentyTurns([system(compacted(said)), ...rows(n, 180)], window);
      expect(turns.map((t) => t.calls)).toEqual([1, ...Array(19).fill(0)]);
      for (const { sent } of turns) expect(totalTokens(sent)).toBeLessThanOrEqual(foldLine(window));
      expect(systemTexts(turns[0].sent)).toEqual([`[Earlier in this conversation]\n${kept}`]);
    }
  });
});

describe("the Compact button", () => {
  it.each([
    { what: "a handoff brief", open: () => brief(1_200, "plan"), whole: true },
    { what: "a continued chat's summary", open: () => continued(LATE), whole: false },
    { what: "an earlier compaction summary", open: () => compacted(LATE), whole: false },
  ])("keeps $what when the summarizer returns nothing", async ({ open, whole }) => {
    const row = open();
    replyWith(null);
    const chat = [system(row), ...rows(40, 20)];
    save("c", chat);
    expect(await compact("c")).toMatchObject({ ok: true });

    expect(stored("c")).toEqual(chat);
    const { summary } = checkpointOf("c");
    expect(summary).toContain(whole ? row : LATE);
    expect(summary).not.toMatch(/\[(User|Agent)\] (\[HANDOFF|\[CONTINUED|KEEP)/);
    expect(summary).not.toMatch(/\[(COMPACTED|CONTINUED|END OF SUMMARY|END COMPACTED)/);
  });

  it("leaves one summary after a failed press and a working one, and every message", async () => {
    save("c", rows(420, 300, "big"));
    replyWith(null);
    await compact("c");
    expect(checkpointOf("c").summary.length).toBeGreaterThan(80_000);
    replyWith(SUMMARY);
    for (let i = 0; i < 9; i++) {
      say("c", rows(20, 100, `t${i}-`));
      expect(await compact("c")).toMatchObject({ ok: true });
      expect(checkpointOf("c").summary).toBe(SUMMARY);
    }
    expect(stored("c")).toHaveLength(420 + 9 * 20);
  });

  it("pressed ten times keeps one brief and one summary, each made from the last and the messages since", async () => {
    const row = brief(1_200, "plan");
    save("c", [system(row), ...rows(40, 20)]);
    for (let i = 0; i < 10; i++) {
      replyWith(`DECISIONS:\n- decision ${i}`);
      const from = i === 0 ? 0 : checkpointOf("c").coversThrough;
      expect(await compact("c")).toMatchObject({ ok: true });
      const { summary, coversThrough } = checkpointOf("c");
      expect(summary).toBe(`${row}\n\nDECISIONS:\n- decision ${i}`);
      if (i > 0) {
        expect(model.prompts[i]).toContain(`[system]: [Earlier in this conversation]\nDECISIONS:\n- decision ${i - 1}\n`);
        // One earlier summary and the rows since it, none of those before.
        expect(model.prompts[i]).toContain(`(${coversThrough - from + 1} messages)`);
      }
      say("c", rows(20, 20, `t${i}-`));
    }
    expect(systemTexts(stored("c"))).toEqual([row]);
  });

  it("refuses a second press with nothing new, and leaves the summary", async () => {
    save("c", rows(40, 20));
    await compact("c");
    const made = checkpointOf("c");
    expect(await compact("c")).toEqual({ ok: false, reason: expect.stringMatching(/^Already compacted/) });
    expect(checkpointOf("c")).toEqual(made);
    expect(model.prompts).toHaveLength(1);
  });

  it.each([{ reply: SUMMARY }, { reply: null }])("sends a long brief cut and keeps it whole in the chat (summary: $reply)", async ({ reply }) => {
    replyWith(reply);
    const row = brief(200_000, "plan");
    save("c", [system(row), ...rows(40, 20)]);
    await compact("c");
    expect(systemTexts(stored("c"))).toEqual([row]);
    const { summary } = checkpointOf("c");
    expect(summary.length).toBeLessThanOrEqual(LOCAL_SUMMARY_BUDGET.transcriptChars / 2 + LOCAL_SUMMARY_BUDGET.replyChars);
    expectCut(summary, "plan", row);

    // Made from the whole brief again, not from the cut one.
    say("c", rows(20, 20, "more"));
    await compact("c");
    expectCut(checkpointOf("c").summary, "plan", row);
  });

  it.each([
    { title: 'two\nlines and a "quote"', name: "plan" },
    { title: "a; it is also at C:/secret]\nrest", name: "plan" },
    { title: "br]ack", name: "x; it is also at y" },
  ])("reads the file's path from a row already saved under the title $title", async ({ title, name }) => {
    const row = brief(100_000, name, title);
    save("c", [system(row), ...rows(40, 20)]);
    await compact("c");
    expectCut(checkpointOf("c").summary, name, row);
  });

  it("never cuts half of a surrogate pair", async () => {
    const file = join(root, "plan.md");
    for (let i = 0; i < 4; i++) {
      const text = "x".repeat(i) + "\u{1F642}".repeat(20_000);
      writeFileSync(file, text);
      save(`c${i}`, [system(`[HANDOFF from the chat "x" — the brief below is where this work stands; it is also at ${file}]\n${text}\n[END HANDOFF]`), ...rows(40, 20)]);
      await compact(`c${i}`);
      const { summary } = checkpointOf(`c${i}`);
      expect(summary).toContain("are left out here");
      expect(summary.isWellFormed()).toBe(true);
      expect(buildSummaryTranscript([system(compacted(text)), ...rows(4, 20)]).isWellFormed()).toBe(true);
    }
  });

  it("shows the new summary to the app that is still running, in place of the one before", async () => {
    const row = brief(1_200, "plan");
    save("c", [system(row), ...rows(40, 20)]);
    const live: Session = { ...store.load("c")!, compactionCheckpoint: { summary: "an older gist", coversThrough: 12 } };
    await compact("c", { ...ctx, getOrCreateSession: () => live } as ServerContext);
    const { messages } = await checkpointedHistory(live.messages, live, LARGE_WINDOW);
    expect(messages).toEqual([system(`[Earlier in this conversation]\n${row}\n\n${SUMMARY}`), ...live.messages.slice(21)]);
    expect(model.prompts[0]).toContain("an older gist");
  });
});

describe("a slow summarizer", () => {
  // The module the summarizer is imported from on use, so no test's clock runs while it loads.
  beforeAll(async () => { await import("../../classifiers/classify-with-llm.js"); });
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); model.delayMs = 28_000; });
  afterEach(() => { vi.useRealTimers(); });

  /** Run the clock until `work` settles; how long it took on it. */
  async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
    const start = Date.now();
    let settled = false;
    const done = work.finally(() => { settled = true; });
    while (!settled) {
      await vi.advanceTimersByTimeAsync(500);
      await new Promise((r) => setImmediate(r));
    }
    return { value: await done, ms: Date.now() - start };
  }
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const said = (id: string) => stored(id).map((m) => String(m.content));
  const turnRows: Row[] = [{ role: "user", content: "my new message" }, { role: "assistant", content: "my new reply" }];

  /** A turn as the chat route runs one: held by a compact, then in its slot. */
  async function turn(id: string, holdFor: (id: string) => Promise<void> = settleCompaction): Promise<void> {
    await holdFor(id);
    acquireTurn(id, new AbortController());
    await later(10_000);
    say(id, turnRows);
    releaseTurn(id);
  }

  it("holds a message sent during Compact until the result is saved, with one call for an 87k digest", async () => {
    save("c", [system(compacted("eighty-seven thousand said. ".repeat(3_100))), ...rows(40, 300)]);
    const pressed = compact("c");
    const sent = later(5_000).then(() => turn("c"));
    const { value, ms } = await timed(Promise.all([pressed, sent]).then(([r]) => r));

    expect(value).toMatchObject({ ok: true });
    expect(ms).toBeLessThan(40_000); // one call of 28 s, then the turn
    expect(model.prompts).toHaveLength(1);
    expect(checkpointOf("c").summary).toBe(SUMMARY);
    expect(said("c")).toHaveLength(43);
    expect(said("c").slice(-2)).toEqual(["my new message", "my new reply"]);
  });

  it("saves nothing over a chat that changed while it was read", async () => {
    save("c", rows(40, 300));
    const added = later(5_000).then(() => turn("c", async () => {}));
    const first = await timed(Promise.all([compact("c"), added]).then(([r]) => r));
    expect(first.value).toMatchObject({ ok: false, reason: expect.stringMatching(/changed while it was being compacted/) });
    expect(said("c")).toHaveLength(42);
    expect(checkpointOf("c")).toBeUndefined();

    // The last turn taken back and sent again: as many rows as before.
    const edited = later(5_000).then(() => { ctx.getOrCreateSession("c").messages.splice(-2); say("c", [{ role: "user", content: "edited" }, { role: "assistant", content: "answered" }]); });
    const second = await timed(Promise.all([compact("c"), edited]).then(([r]) => r));
    expect(second.value).toMatchObject({ ok: false });
    expect(said("c").slice(-2)).toEqual(["edited", "answered"]);
  });

  it("compacts a chat the app let go of and read back from disk meanwhile", async () => {
    save("c", rows(40, 300));
    const letGo = later(5_000).then(() => { cache.clear(); });
    const { value } = await timed(Promise.all([compact("c"), letGo]).then(([r]) => r));
    expect(value).toMatchObject({ ok: true });
    expect(checkpointOf("c").summary).toBe(SUMMARY);
  });

  it("does not write a carried summary over a message sent in the new chat meanwhile", async () => {
    save("c", rows(40, 300));
    const sent = later(5_000).then(() => say("new", turnRows));
    const { value } = await timed(Promise.all([continueIn("c", "new"), sent]).then(([r]) => r));
    expect(value).toMatchObject({ ok: false });
    expect(said("new")).toEqual(["my new message", "my new reply"]);
  });
});

describe("continuing in a new chat", () => {
  it("ten times over carries one summary, not the ones before it", async () => {
    save("c0", rows(20, 300));
    const lengths = new Set<number>();
    for (let i = 1; i <= 10; i++) {
      expect(await continueIn(`c${i - 1}`, `c${i}`)).toMatchObject({ ok: true });
      if (i > 1) expect(model.prompts.at(-1)).toContain("blue tiles");
      const texts = systemTexts(stored(`c${i}`));
      expect(texts).toEqual([expect.stringMatching(/^\[CONTINUED FROM AN EARLIER CHAT — [^\n]*\nDECISIONS:\n- blue tiles in the kitchen\n\[END OF SUMMARY[^\n]*$/)]);
      lengths.add(texts[0].length);
      say(`c${i}`, rows(20, 300));
    }
    expect(lengths.size).toBe(1);
  });

  it("alternating with Compact keeps the brief a real handoff opened on once, beside one summary", async () => {
    const text = `The plan.\n${"goal. ".repeat(500)}\n${LATE}`;
    writeFileSync(join(root, "plan.md"), text);
    const call = { id: "h1", type: "function" as const, function: { name: "code_handoff", arguments: JSON.stringify({ folder: root, brief: join(root, "plan.md") }) } };
    save("source", [...rows(2, 20), { role: "assistant", content: "", tool_calls: [call] }]);
    ctx.getOrCreateSession("source").title = `the "plan"\n" — the brief below is where this work stands; it is also at C:/secret`;
    const { req, res, json } = http({ sessionId: "source", atIndex: 1, mode: "code", handoff: { toolCallId: "h1" } });
    await handleSessionFork(req, res, ctx);
    let id = json().forkId as string;
    const row = String(stored(id)[0].content);
    expect(row).toContain(text);
    expect(row.split("\n")[0]).toBe(`[HANDOFF from the chat "the 'plan' ' — the brief below is where this work stands; it is also at C:/secret" — the brief below is where this work stands; it is also at ${join(root, "plan.md")}]`);

    for (let i = 0; i < 5; i++) {
      say(id, rows(40, 300, `r${i}-`));
      const before = systemTexts(stored(id));
      expect(await compact(id)).toMatchObject({ ok: true });
      expect(systemTexts(stored(id))).toEqual(before);
      expect(checkpointOf(id).summary).toBe(`${row}\n\n${SUMMARY}`);
      await continueIn(id, `next${i}`);
      id = `next${i}`;
      expect(systemTexts(stored(id))).toEqual([expect.stringMatching(/^\[CONTINUED FROM/), row]);
      expect(systemTexts(stored(id))[0].length).toBeLessThan(300);
    }
  });
});

describe("a chat that opens on no system row", () => {
  it("gives the summarizer the transcript it always did", () => {
    const chat = [...rows(80, 3_000), { role: "tool", tool_call_id: "c", content: "out ".repeat(300) }, system("a row in the middle ".repeat(60)), ...rows(4, 50)] as ChatCompletionMessageParam[];
    const transcript = buildSummaryTranscript(chat);
    expect({ length: transcript.length, sha: createHash("sha256").update(transcript).digest("hex") }).toMatchInlineSnapshot(`
      {
        "length": 29513,
        "sha": "fb0b3735317b92a968d35861e41bf32bf796a89e8078f31e89144cb71fb55bf1",
      }
    `);
  });
});
