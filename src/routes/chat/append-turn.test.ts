// A chat that opens on another chat's summary (POST /api/compact/continue) or
// on a handoff brief (POST /api/sessions/fork with a handoff) keeps that row:
// it is the only copy of what came before that the model has.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

// The summary's text is a model's; everything else here is the real path.
vi.mock("../../context-manager/compaction.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../context-manager/compaction.js")>()),
  summarizeOldMessages: async () => "We chose the blue tiles.",
}));

import { turnHistory } from "../../agent-request/prepare-request/turn-history.js";
import { foldSystemRowsIntoPrompt } from "../../canonical-loop/chat-runner/message-convert.js";
import { getRuntimeConfig } from "../../config.js";
import { SessionStore } from "../../memory/session-store.js";
import { SecurityLayer } from "../../security/layer/index.js";
import type { ServerContext } from "../../server-context.js";
import type { Session } from "../../types.js";
import { handleSessionFork } from "../sessions-fork.js";
import { appendTurnToSession } from "./append-turn.js";
import { handleCompactRoute } from "./compact-route.js";
import { handleContinueInNewChatRoute } from "./continue-in-new-chat-route.js";

let root: string;
let store: SessionStore;
let ctx: ServerContext;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-append-turn-"));
  vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
  store = new SessionStore(join(root, "data"));
  ctx = {
    flushSession: async () => {},
    getOrCreateSession: (id: string): Session => store.load(id) ?? { id, title: "New Chat", messages: [], createdAt: 1, updatedAt: 1 },
    saveSession: (s: Session) => store.save(s),
    sessionStore: store,
    security: new SecurityLayer(getRuntimeConfig().workspace, "unrestricted"),
    projectStore: { list: () => [], findByName: () => undefined, create: (p: object) => ({ id: "proj-repo", ...p }) },
  } as unknown as ServerContext;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function mockJsonRequest(body: unknown): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers: {}, socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
}

function mockResponse(): { res: ServerResponse; body: string } {
  const out = { body: "" } as { res: ServerResponse; body: string };
  out.res = { writeHead: () => out.res, setHeader: () => out.res, end: (d?: string) => { out.body = d ?? ""; } } as unknown as ServerResponse;
  return out;
}

const exchange = (n: number): ChatCompletionMessageParam[] => [
  { role: "user", content: `question ${n}` },
  { role: "assistant", content: `answer ${n}` },
];

function saveOldChat(extra: ChatCompletionMessageParam[] = []): void {
  const messages = [...Array.from({ length: 20 }, (_, i) => exchange(i)).flat(), ...extra];
  store.save({ id: "chat-old", title: "tiles", messages, createdAt: 1, updatedAt: 1 });
}

async function continued(): Promise<string> {
  saveOldChat();
  const out = mockResponse();
  await handleContinueInNewChatRoute("POST", new URL("http://x/api/compact/continue"), mockJsonRequest({ sessionId: "chat-old", newSessionId: "chat-new" }), out.res, ctx);
  expect(JSON.parse(out.body)).toMatchObject({ ok: true });
  return "chat-new";
}

async function handedOff(): Promise<string> {
  writeFileSync(join(root, "plan.md"), "We chose the blue tiles.");
  const call = { id: "h1", type: "function" as const, function: { name: "code_handoff", arguments: JSON.stringify({ folder: root, brief: join(root, "plan.md") }) } };
  saveOldChat([{ role: "assistant", content: "", tool_calls: [call] }]);
  const out = mockResponse();
  await handleSessionFork(mockJsonRequest({ sessionId: "chat-old", atIndex: 1, mode: "code", handoff: { toolCallId: "h1" } }), out.res, ctx);
  const body = JSON.parse(out.body) as { ok?: boolean; forkId: string };
  expect(body.ok).toBe(true);
  return body.forkId;
}

async function compacted(): Promise<string> {
  saveOldChat();
  const out = mockResponse();
  await handleCompactRoute("POST", new URL("http://x/api/compact"), mockJsonRequest({ sessionId: "chat-old" }), out.res, ctx);
  expect(JSON.parse(out.body)).toMatchObject({ ok: true });
  return "chat-old";
}

/** The system prompt a turn in this chat would send, as chat turns build it. */
async function promptSent(id: string): Promise<string> {
  const { messages } = await turnHistory({ sessionMessages: store.load(id)!.messages }, { provider: "anthropic", model: "claude-opus-5-5" });
  return foldSystemRowsIntoPrompt("BASE", messages);
}

describe("the row a chat opens on stays through its turns", () => {
  it.each([
    { what: "a chat continued from another's summary", open: continued },
    { what: "a code session opened on a handoff brief", open: handedOff },
    { what: "a chat the user compacted", open: compacted },
  ])("$what", async ({ open }) => {
    const id = await open();
    const opening = store.load(id)!.messages;
    expect(opening[0].role).toBe("system");

    for (const turn of [1, 2]) {
      expect(await promptSent(id), `sent on turn ${turn}`).toContain("We chose the blue tiles.");
      const session = store.load(id)!;
      appendTurnToSession(session, exchange(100 + turn));
      store.save(session);
    }

    expect(store.load(id)!.messages).toEqual([...opening, ...exchange(101), ...exchange(102)]);
    expect(await promptSent(id)).toContain("We chose the blue tiles.");
  });
});

describe("what a turn adds", () => {
  it("is never a system row: a run's own prompt is not part of the conversation", () => {
    const session = { messages: exchange(1) };
    appendTurnToSession(session, [{ role: "system", content: "You are the agent." }, ...exchange(2)]);
    expect(session.messages).toEqual([...exchange(1), ...exchange(2)]);
  });

  it("leaves out empty rows and keeps tool rows and pictures", () => {
    const picture = { role: "user", content: "", images: [{ name: "a.png", url: "/a.png" }] } as unknown as ChatCompletionMessageParam;
    const tool: ChatCompletionMessageParam = { role: "tool", tool_call_id: "t1", content: "" };
    const session = { messages: [] as ChatCompletionMessageParam[] };
    appendTurnToSession(session, [picture, tool, { role: "assistant", content: "" }]);
    expect(session.messages).toEqual([picture, tool]);
  });
});
