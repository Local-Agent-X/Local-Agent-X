// PATCH /api/sessions/<id> renames the live copy of the chat, the one a running
// turn saves. It used to rename a copy read from disk, so the chat's next save
// wrote the old title back.
import { describe, expect, it, vi } from "vitest";

import type { ServerContext } from "../server-context.js";
import type { Session } from "../types.js";
import { handleSessionRoutes } from "./sessions.js";

type Args = Parameters<typeof handleSessionRoutes>;

async function patch(ctx: ServerContext, id: string, title: string): Promise<number> {
  const res = { status: 0, body: "", writeHead(status: number) { res.status = status; return res; }, end(chunk?: string) { if (chunk) res.body = chunk; return res; } };
  const body = JSON.stringify({ title });
  const req = {
    headers: { "content-type": "application/json" },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
    on(event: string, fn: (chunk?: Buffer) => void) {
      if (event === "data") fn(Buffer.from(body));
      if (event === "end") fn();
      return req;
    },
  };
  await handleSessionRoutes("PATCH", new URL(`http://127.0.0.1/api/sessions/${id}`), req as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
  return res.status;
}

describe("PATCH /api/sessions/<id>", () => {
  it("renames the live copy a running turn saves", async () => {
    const live = { id: "chat-1", title: "hey can you look at this", messages: [], createdAt: 0, updatedAt: 0 } as Session;
    const fromDisk = { ...live };
    const saveSession = vi.fn();
    const ctx = {
      sessionStore: { load: () => fromDisk },
      getOrCreateSession: () => live,
      saveSession,
    } as unknown as ServerContext;
    expect(await patch(ctx, "chat-1", "Invoice total")).toBe(200);
    expect(live.title).toBe("Invoice total");
    expect(saveSession).toHaveBeenCalledWith(live);
  });

  it("answers 404 for a chat that does not exist, and makes none", async () => {
    const getOrCreateSession = vi.fn();
    const ctx = { sessionStore: { load: () => null }, getOrCreateSession, saveSession: vi.fn() } as unknown as ServerContext;
    expect(await patch(ctx, "chat-missing", "x")).toBe(404);
    expect(getOrCreateSession).not.toHaveBeenCalled();
  });
});
