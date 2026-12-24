// GET /api/sessions/<id> answers 200 with an empty "New Chat" for an id it has
// never seen, so `exists` is how the phone tells a new chat from one this
// machine holds. Real store and real session cache: the cache keeps that empty
// chat, and a second read must not take it for a saved one.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MemoryIndex } from "../src/memory/index.js";
import { SessionStore } from "../src/memory/session-store.js";
import { handleSessionRoutes } from "../src/routes/sessions.js";
import type { ServerContext } from "../src/server-context.js";
import { createSessionHelpers } from "../src/server/session-helpers.js";
import type { Session } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "lax-session-exists-")); });
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const HELLO: Session["messages"] = [{ role: "user", content: "hello" }];

function setup(seed: Array<{ id: string; messages: Session["messages"] }> = []) {
  const sessionStore = new SessionStore(dataDir);
  for (const s of seed) sessionStore.save({ ...s, title: s.id, createdAt: 1, updatedAt: 1 });
  const memoryIndex = {
    markDirty() {}, async indexChunksIdempotent() { return { added: 0 }; }, forgetChunksAtPath: () => 0,
  } as unknown as MemoryIndex;
  const helpers = createSessionHelpers({ sessionStore, memoryIndex, dataDir, maxCached: 10 });
  const ctx = {
    dataDir, sessionStore, memoryIndex, ...helpers,
    chatWs: { getActiveChats: () => [] },
    broadcastAll: () => 0,
  } as unknown as ServerContext;
  const call = async (method: string, path: string) => {
    const cap = mockResponse();
    expect(await handleSessionRoutes(method, new URL(`http://test/api/sessions/${path}`), mockJsonRequest({}), cap.res, ctx, "user")).toBe(true);
    expect(cap.status).toBe(200);
    return JSON.parse(cap.body) as Record<string, unknown>;
  };
  return { ctx, sessionStore, call };
}

describe("GET /api/sessions/<id>: exists", () => {
  it("is true for a saved chat with messages", async () => {
    const { call } = setup([{ id: "chat-a", messages: HELLO }]);
    expect(await call("GET", "chat-a")).toMatchObject({ id: "chat-a", messages: HELLO, exists: true });
  });

  it("is true for a chat saved with no messages", async () => {
    const { call } = setup([{ id: "chat-empty", messages: [] }]);
    expect(await call("GET", "chat-empty")).toMatchObject({ messages: [], exists: true });
  });

  it("is false for an unknown id, however often it is asked", async () => {
    const { call, sessionStore } = setup();
    expect(await call("GET", "chat-new")).toMatchObject({ title: "New Chat", messages: [], exists: false });
    expect(await call("GET", "chat-new")).toMatchObject({ exists: false });
    expect(sessionStore.load("chat-new")).toBeNull();
  });

  it("is true once a first message is in memory, before it is saved", async () => {
    const { ctx, call, sessionStore } = setup();
    ctx.getOrCreateSession("chat-live").messages.push(...HELLO);
    expect(await call("GET", "chat-live")).toMatchObject({ exists: true });
    expect(sessionStore.load("chat-live")).toBeNull();
  });

  it.each([["with messages", HELLO], ["empty", []]])("stays true for a deleted chat (%s): Delete keeps it openable by id", async (_label, messages) => {
    const { call } = setup([{ id: "chat-gone", messages }]);
    expect(await call("DELETE", "chat-gone")).toEqual({ ok: true, removed: true });
    const body = await call("GET", "chat-gone");
    expect(body).toMatchObject({ messages, exists: true });
    expect(body.removedAt).toBeGreaterThan(0);
  });

  it("is false after an erase, even when the chat was open", async () => {
    const { call } = setup([{ id: "chat-erased", messages: HELLO }]);
    expect(await call("GET", "chat-erased")).toMatchObject({ exists: true });
    expect(await call("POST", "chat-erased/erase")).toEqual({ ok: true, erased: true });
    expect(await call("GET", "chat-erased")).toMatchObject({ messages: [], exists: false });
  });

  it("leaves ?view=raw as the stored session", async () => {
    const { call, sessionStore } = setup([{ id: "chat-a", messages: HELLO }]);
    expect(await call("GET", "chat-a?view=raw")).toEqual(JSON.parse(JSON.stringify(sessionStore.load("chat-a"))));
    expect(await call("GET", "chat-new?view=raw")).not.toHaveProperty("exists");
  });
});
