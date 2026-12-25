/**
 * GET /api/sessions/:id/messages and /export read the conversation the
 * SessionStore keeps (sessions/<id>.jsonl). Both used to look for `<id>.json`
 * files no store writes any more, so both answered 404 for every session, and
 * "Continue in Code mode" opened its fork with no messages.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleSessionRoutes } from "../src/routes/sessions.js";
import { SessionStore } from "../src/memory/session-store.js";
import type { ServerContext } from "../src/server-context.js";
import type { Session } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function storeWith(session: Session) {
  const dir = mkdtempSync(join(tmpdir(), "lax-sessions-"));
  dirs.push(dir);
  const sessionStore = new SessionStore(dir);
  sessionStore.save(session);
  const ctx = { sessionStore, flushSession: vi.fn(async () => {}) } as unknown as ServerContext;
  return ctx;
}

const session: Session = {
  id: "chat-fork-1", title: "Code: recipes",
  messages: [
    { role: "user", content: "build the recipe library" },
    { role: "assistant", content: "on it" },
  ],
  createdAt: 1, updatedAt: 2,
};

async function get(ctx: ServerContext, path: string) {
  const cap = mockResponse();
  await handleSessionRoutes("GET", new URL(`http://test${path}`), mockJsonRequest({}), cap.res, ctx, "user");
  return { status: cap.status, body: JSON.parse(cap.body) };
}

describe("session messages and export read the stored conversation", () => {
  it("pages the messages, after the session's pending write lands", async () => {
    const ctx = storeWith(session);
    const r = await get(ctx, "/api/sessions/chat-fork-1/messages");
    expect(r.status).toBe(200);
    expect(r.body.messages.map((m: { content: string }) => m.content)).toEqual(["build the recipe library", "on it"]);
    expect(ctx.flushSession).toHaveBeenCalledWith("chat-fork-1");
  });

  it("exports the conversation", async () => {
    const r = await get(storeWith(session), "/api/sessions/chat-fork-1/export?format=markdown");
    expect(r.status).toBe(200);
    expect(r.body).toContain("build the recipe library");
  });

  // The model's copy keeps what it was shown; the live stream masks it on the
  // way to a client, so every way of reading it back does too.
  it("masks a credential the assistant or a tool put there, and keeps the user's own words", async () => {
    const key = "ghp_" + "a1B2".repeat(10);
    const holding: Session = {
      ...session, id: "chat-keys",
      messages: [
        { role: "user", content: `use ${key}` },
        { role: "assistant", content: `saving ${key}`, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: `echo ${key}` }) } }] },
        { role: "tool", tool_call_id: "c1", content: key },
        { role: "assistant", content: `saved ${key}, done` },
      ],
    };
    holding.compactionCheckpoint = { summary: `the key is ${key}, done`, coversThrough: 1 };
    const ctx = storeWith(holding);
    (ctx as unknown as { getOrCreateSession: () => Session }).getOrCreateSession = () => ctx.sessionStore.load("chat-keys")!;
    for (const path of ["/messages", "/export", "", "?view=raw"]) {
      const { status, body } = await get(ctx, `/api/sessions/chat-keys${path}`);
      expect(status, path).toBe(200);
      const messages = (typeof body === "string" ? JSON.parse(body).session : body).messages as Array<{ role: string }>;
      expect(messages.length, path).toBeGreaterThan(1);
      for (const m of messages) (m.role === "user" ? expect(JSON.stringify(m), path) : expect(JSON.stringify(m), path).not).toContain(key);
      expect(JSON.stringify(messages), path).toContain(", done");
      expect(JSON.stringify(typeof body === "string" ? JSON.parse(body).session.compactionCheckpoint : body.compactionCheckpoint) ?? "", path).not.toContain(key);
    }
    expect(JSON.stringify(ctx.sessionStore.load("chat-keys"))).toContain(`saved ${key}`);
  });

  it("answers 404 for a session that does not exist", async () => {
    const ctx = storeWith(session);
    expect((await get(ctx, "/api/sessions/chat-missing/messages")).status).toBe(404);
    expect((await get(ctx, "/api/sessions/chat-missing/export")).status).toBe(404);
  });
});
