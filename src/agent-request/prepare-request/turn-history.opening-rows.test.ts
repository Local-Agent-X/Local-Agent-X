// A messaging chat, an app's thread and a peer's thread send only their last
// rows. The system rows a chat opens on (a compaction or continued summary, a
// handoff brief) are the model's only copy of what came before, so they are
// sent beside those rows however long the chat gets. Driven through the real
// callers and the real turn runner; only the rest of request preparation and
// the model's run are replaced.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ServerContext } from "../../server-context.js";
import type { Session } from "../../types.js";

type Row = ChatCompletionMessageParam;
const sent = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("../index.js", () => ({
  prepareAgentRequest: async (input: Parameters<typeof turnHistory>[0]) => ({
    apiKey: "k", provider: "xai", model: "grok", tools: [], images: [], systemPrompt: "", renderedPromptSections: [],
    cleanHistory: (await turnHistory(input, { provider: "xai", model: "grok" })).messages,
  }),
}));
vi.mock("../../routing/index.js", () => ({
  routeMessage: async () => ({ destination: "agent" }), hasDiscussPrefix: () => false, stripDiscussPrefix: (m: string) => m,
}));
vi.mock("../../routes/chat/run-chat-turn/canonical-run.js", () => ({
  runCanonicalChat: async ({ prepared }: { prepared: { cleanHistory: unknown[] } }) => { sent.rows = prepared.cleanHistory; return { doneEmitted: true }; },
}));
vi.mock("../../session/chat-title.js", async (original) => ({
  ...(await original<typeof import("../../session/chat-title.js")>()), nameChatAtFirstMessage: () => {},
}));

import { DEFAULT_CARRY_CHARS } from "../../context-manager/opening-rows.js";
import { appChatSessionId, runAppChatTurn } from "../../server/app-chat-turn.js";
import { createInboundChannelRunner } from "../../server/inbound-channel-runner.js";
import { turnHistory } from "./turn-history.js";

const SUMMARY = "[COMPACTED CONTEXT — 40 messages summarized]\nCONSTRAINTS:\n- never touch the billing table\n[END COMPACTED CONTEXT — 20 recent messages follow]";
const system = (content: string): Row => ({ role: "system", content });
const talk = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }) as Row);
const history = async (sessionMessages: Row[], maxHistory = 30) => (await turnHistory({ sessionMessages, maxHistory }, { provider: "xai", model: "grok" })).messages;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-turn-history-")); sent.rows = []; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function contextHolding(messages: Row[]): ServerContext {
  const sessions = new Map<string, Session>();
  return {
    dataDir: dir, sessionStore: { load: (id: string) => sessions.get(id) ?? null }, flushSession: async () => {},
    getOrCreateSession: (id: string) => {
      const session = sessions.get(id) ?? { id, title: "t", messages, createdAt: 1, updatedAt: 1 };
      sessions.set(id, session);
      return session;
    },
    saveSession: async () => {}, broadcastAll: () => 0, setActiveOnEvent: () => {}, setActiveRuntime: () => {}, setActiveBrowserSessionId: () => {},
    chatWs: { emit: () => {}, failChat: () => {}, failChatIfCurrent: () => true, startChat: () => ({ abort: new AbortController(), onEvent: () => {} }) },
  } as unknown as ServerContext;
}

describe("a caller that sends only the last rows still sends what the chat opened on", () => {
  const chat = [system(SUMMARY), ...talk(40)];
  const expected = [system(SUMMARY), ...talk(40).slice(-30)];

  it("a Telegram message", async () => {
    await createInboundChannelRunner({ getContext: async () => contextHolding(chat) })("telegram", { from: "42", name: "Sam", text: "go on", sessionId: "telegram-42" });
    expect(sent.rows).toEqual(expected);
  });

  it("an app's thread", async () => {
    expect(appChatSessionId("planner", "main")).toMatch(/^appchat-/);
    await runAppChatTurn(contextHolding(chat), { appId: "planner", thread: "main", message: "go on", persona: "" }, () => {});
    expect(sent.rows).toEqual(expected);
  });
});

describe("the rows a chat opens on, beside the last maxHistory", () => {
  it("a summary and a brief both stay, in order", async () => {
    const brief = system('[HANDOFF from the chat "x" — the brief below is where this work stands; it is also at C:/repo/plan.md]\nThe plan.\n[END HANDOFF]');
    expect(await history([system(SUMMARY), brief, ...talk(200)])).toEqual([system(SUMMARY), brief, ...talk(200).slice(-30)]);
  });

  it("take no more than an opening row's share together, and say what was left out", async () => {
    const path = join(dir, "plan.md");
    const plan = `Port 4100.\n${"goal and background. ".repeat(10_000)}\nAsk before any deploy.`;
    writeFileSync(path, plan);
    const digest = `[COMPACTED CONTEXT — 400 messages summarized]\n${"[User] said this. ".repeat(5_000)}\nthe newest thing said\n[END COMPACTED CONTEXT]`;
    const brief = `[HANDOFF from the chat "x" — the brief below is where this work stands; it is also at ${path}]\n${plan}\n[END HANDOFF]`;
    const out = await history([system(digest), system(brief), ...talk(40)]);

    expect(out).toHaveLength(32);
    const [one, two] = out.map((m) => String(m.content));
    expect(one.length + two.length).toBeLessThanOrEqual(DEFAULT_CARRY_CHARS);
    expect(one).toMatch(/^\[The first \d+ characters of this earlier summary are left out\.\]/);
    expect(one).toContain("the newest thing said");
    expect(two).toContain("Port 4100.");
    expect(two).toContain("Ask before any deploy.");
    expect(two).toContain(`The brief's file is ${path}`);
  });

  it.each([1, 5, 30, 31])("a chat of %i rows with none sends what it always did", async (n) => {
    expect(await history(talk(n))).toEqual(talk(n).slice(-30));
    const midway = [...talk(6), system("a row further on"), ...talk(n)];
    expect(await history(midway, 5)).toEqual(midway.slice(-5));
  });
});
