// Compact by hand shortens what the model is sent and nothing else, whichever
// provider answers and whichever way the chat goes on. The view is built once,
// before a provider is chosen (turnHistory), and its summary row is folded into
// the system prompt for all of them (foldSystemRowsIntoPrompt): this is that
// shared seam, with every provider's window listed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

vi.mock("../src/context-manager/compaction.js", () => ({ summarizeOldMessages: async () => "the gist" }));
vi.mock("../src/local-runtimes/window-settle.js", () => ({ settleLocalModelWindow: async () => {} }));
vi.mock("../src/chat-ws/broadcast.js", async (original) => ({ ...(await original<typeof import("../src/chat-ws/broadcast.js")>()), broadcastAll: () => {} }));

import { turnHistory } from "../src/agent-request/prepare-request/turn-history.js";
import { foldSystemRowsIntoPrompt } from "../src/canonical-loop/chat-runner/message-convert.js";
import { SessionStore } from "../src/memory/session-store.js";
import { COMPACTION_PREFIX, type Session } from "../src/types.js";
import { PROVIDER_IDS, type ProviderId } from "../src/providers/provider-ids.js";
import { sanitizeHistory } from "../src/providers/sanitize.js";
import { handleCompactRoute } from "../src/routes/chat/compact-route.js";
import { handleRetractRoute } from "../src/routes/chat/retract-route.js";
import { handleSessionFork } from "../src/routes/sessions-fork.js";
import { searchSessions } from "../src/routes/sessions.js";
import type { ServerContext } from "../src/server-context.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { manualCut } from "../src/context-manager/checkpoint-history.js";

type Row = ChatCompletionMessageParam;

const MODELS: Record<ProviderId, string> = {
  anthropic: "claude-opus-5-5",
  "anthropic-api": "claude-opus-5-5",
  codex: "gpt-6.2-sol",
  openai: "gpt-6.2-sol",
  xai: "grok-4.7",
  gemini: "gemini-4-carbon",
  "ollama-cloud": "gpt-oss-120b",
  local: "some-local-model",
  custom: "custom-model",
};
const GIST = "[Earlier in this conversation]\nthe gist";

let dir: string;
let store: SessionStore;
let chats: Map<string, Session>;
let ctx: ServerContext;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-manual-cp-"));
  store = new SessionStore(dir);
  chats = new Map();
  ctx = {
    flushSession: async () => {},
    getOrCreateSession: (id: string) => { const s = chats.get(id) ?? store.load(id)!; chats.set(id, s); return s; },
    saveSession: (s: Session) => { chats.set(s.id, s); store.save(s); },
    sessionStore: store,
    projectStore: { list: () => [] },
  } as unknown as ServerContext;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const talk = (n: number, tag = "m"): Row[] => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${tag}${i}` }) as Row);
const save = (messages: Row[]) => ctx.saveSession({ id: "c", title: "t", messages, createdAt: 1, updatedAt: 1 } as Session);

async function post(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = mockResponse();
  const handle = path === "/api/compact" ? handleCompactRoute : handleRetractRoute;
  await handle("POST", new URL(`http://x${path}`), mockJsonRequest({ sessionId: "c", ...body }), out.res, ctx);
  return JSON.parse(out.body) as Record<string, unknown>;
}
/** The chat as a restarted app reads it. */
const reloaded = (id = "c") => new SessionStore(dir).load(id)!;
const sentNext = async (provider: ProviderId, maxHistory?: number, id = "c") => {
  const chat = reloaded(id);
  return (await turnHistory({ sessionMessages: chat.messages, compactionCheckpoint: chat.compactionCheckpoint, maxHistory, sessionId: id }, { provider, model: MODELS[provider] })).messages;
};

describe("the next request after a compact", () => {
  it("lists every provider", () => {
    expect(Object.keys(MODELS).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  for (const provider of PROVIDER_IDS) {
    it(`carries the summary and the recent messages on ${provider}, and the chat keeps them all`, async () => {
      const chat = talk(60);
      save(chat);
      expect(await post("/api/compact", {})).toEqual({ ok: true, compactedAt: 40, oldCount: 40, recentCount: 20 });
      expect(reloaded().messages).toEqual(chat);
      const sent = await sentNext(provider);
      expect(sent).toEqual([{ role: "system", content: GIST }, ...chat.slice(40)]);
      expect(foldSystemRowsIntoPrompt("the prompt", sent)).toBe(`the prompt\n\n${GIST}`);
    });

    // A messaging channel, an app's chat, another Agent X (run-chat-turn maxHistory).
    it(`carries the summary on ${provider} where the caller caps the messages`, async () => {
      const chat = talk(60);
      save(chat);
      await post("/api/compact", {});
      const later = talk(30, "later");
      save([...chat, ...later]);
      chats.get("c")!.compactionCheckpoint = { summary: "the gist", coversThrough: 40 };
      store.save(chats.get("c")!);
      expect(await sentNext(provider, 30)).toEqual([{ role: "system", content: GIST }, ...later]);
    });

    it(`sends a call with its results on ${provider}, after a compact stored inside them and where the caller caps the messages`, async () => {
      const ids = ["p1", "p2", "p3", "p4"];
      const step: Row[] = [
        { role: "assistant", content: "", tool_calls: ids.map((id) => ({ id, type: "function" as const, function: { name: "bash", arguments: "{}" } })) },
        ...ids.map((id): Row => ({ role: "tool", tool_call_id: id, content: `out ${id}` })),
      ];
      const chat = [...talk(20), ...step, { role: "assistant", content: "done" } as Row];
      save(chat);
      expect(await sentNext(provider, 3)).toEqual(chat.slice(20));
      chats.get("c")!.compactionCheckpoint = { summary: "the gist", coversThrough: 23 };
      store.save(chats.get("c")!);
      expect(await sentNext(provider)).toEqual([{ role: "system", content: GIST }, ...chat.slice(20)]);
    });
  }
});

describe("a chat compacted before its messages were kept", () => {
  const old: Row[] = [{ role: "system", content: `${COMPACTION_PREFIX} 40 messages summarized]\nthe old gist\n[END COMPACTED CONTEXT — 20 recent messages follow]` }, ...talk(39)];

  it("opens and reads as it did", async () => {
    save(old);
    expect(reloaded().messages).toEqual(old);
    expect(await sentNext("codex")).toEqual(old);
    expect(await sentNext("codex", 10)).toEqual([old[0], ...old.slice(-10)]);
  });

  it("compacts again without losing a message, and still has the summary after a restart", async () => {
    save(old);
    expect(await post("/api/compact", {})).toMatchObject({ ok: true });
    const { messages, compactionCheckpoint } = reloaded();
    expect(messages).toEqual(old);
    expect(await sentNext("codex")).toEqual([{ role: "system", content: GIST }, ...old.slice(compactionCheckpoint!.coversThrough)]);
  });
});

describe("where the cut falls", () => {
  const call = (id: string): Row => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "bash", arguments: "{}" } }] });
  const result = (id: string): Row => ({ role: "tool", tool_call_id: id, content: "out" });
  const steps = (n: number): Row[] => Array.from({ length: n }, (_, i) => [call(`c${i}`), result(`c${i}`)]).flat();

  it("on the next user message", () => {
    expect(manualCut(talk(41), undefined)).toBe(22);
  });

  it("nor between two results of one call, with the user's words among them", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const many: Row = { role: "assistant", content: "", tool_calls: ids.map((id) => ({ id, type: "function", function: { name: "bash", arguments: "{}" } })) };
    const rows: Row[] = [...talk(20), many, ...ids.slice(0, 6).map(result), { role: "user", content: "faster" }, ...ids.slice(6).map(result), ...talk(12, "after").slice(1)];
    expect(rows.length - 20).toBeGreaterThan(20); // the newest rows start inside the results
    expect(manualCut(rows, undefined)).toBe(20);
  });

  it("never between a call and its result, in a turn longer than what is kept", () => {
    const rows = sanitizeHistory([...talk(2), { role: "user", content: "do it" }, ...steps(30), { role: "assistant", content: "done" }]);
    const cut = manualCut(rows, undefined)!;
    expect(rows.length - cut).toBeGreaterThanOrEqual(19);
    expect(rows[cut].role).toBe("assistant");
  });

  it("before the call, when all that is kept are results of its calls", () => {
    for (const n of [6, 24]) {
      const ids = Array.from({ length: n }, (_, i) => `p${i}`);
      const calls = { ...call("p0"), tool_calls: ids.flatMap((id) => (call(id) as { tool_calls: object[] }).tool_calls) } as Row;
      const rows = sanitizeHistory([...talk(2), { role: "user", content: "do it" }, calls, ...ids.map(result)]);
      expect(rows[manualCut(rows, undefined)!], `${n} calls`).toMatchObject({ role: "assistant", tool_calls: { length: n } });
    }
  });

  it("nowhere, when a checkpoint already covers as much", () => {
    expect(manualCut(talk(60), { summary: "s", coversThrough: 52 })).toBeNull();
    expect(manualCut(talk(60), { summary: "s", coversThrough: 40 })).toBeNull();
    expect(manualCut(talk(62), { summary: "s", coversThrough: 40 })).toBe(42);
  });

  it("as if there were none, when the checkpoint counts rows that are gone", () => {
    expect(manualCut(talk(30), { summary: "s", coversThrough: 99 })).toBe(10);
  });
});

describe("changing a compacted chat", () => {
  beforeEach(async () => { save(talk(60)); await post("/api/compact", {}); });

  it("takes back a recent turn and keeps the summary", async () => {
    expect(await post("/api/retract", { mode: "turn" })).toMatchObject({ ok: true, messageCount: 58 });
    expect(reloaded().compactionCheckpoint).toEqual({ summary: "the gist", coversThrough: 40 });
  });

  it("takes back turns the summary covers, and then sends what is left, not the summary", async () => {
    for (let i = 0; i < 11; i++) expect(await post("/api/retract", { mode: "turn" })).toMatchObject({ ok: true });
    const left = talk(38);
    expect(reloaded().messages).toEqual(left);
    expect(await sentNext("codex")).toEqual(left);
    // Nor once as many messages as it covered are there again.
    const live = chats.get("c")!;
    live.messages.push(...talk(20, "new"));
    store.save(live);
    expect(await sentNext("codex")).toEqual([...left, ...talk(20, "new")]);
  });

  it("forks with the summary when the fork holds what it covers, and without when not", async () => {
    const fork = async (atIndex: number): Promise<Session> => {
      const out = mockResponse();
      await handleSessionFork(mockJsonRequest({ sessionId: "c", atIndex }), out.res, ctx);
      return reloaded((JSON.parse(out.body) as { forkId: string }).forkId);
    };
    const late = await fork(49);
    expect(late.messages).toEqual(talk(50));
    expect(late.compactionCheckpoint).toEqual({ summary: "the gist", coversThrough: 40 });
    const early = await fork(9);
    expect(early.messages).toEqual(talk(10));
    expect(early.compactionCheckpoint).toBeUndefined();
    expect(chats.get(early.id)!.compactionCheckpoint).toBeUndefined();
  });

  it("finds an older message by search", () => {
    const [hit] = searchSessions(new SessionStore(dir) as Parameters<typeof searchSessions>[0], "m11");
    expect(hit).toMatchObject({ sessionId: "c", matches: [{ role: "assistant", index: 11 }] });
  });
});
