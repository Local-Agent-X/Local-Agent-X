// POST /api/compact/continue starts the new chat with a summary of the old
// one and leaves the old chat untouched; it never runs under a live turn and
// never overwrites a chat that already has messages.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

const state = vi.hoisted(() => ({ active: false, summary: "what was decided" as string | null, credential: null as string | null, during: null as (() => Promise<void>) | null }));
vi.mock("../../auth/resolve.js", () => ({ resolveCredential: async () => (state.credential ? { credential: state.credential } : null) }));
vi.mock("../../session/turn-lock.js", () => ({ hasActiveTurn: () => state.active }));
vi.mock("../../context-manager/compaction.js", () => ({ summarizeOldMessages: async () => { await state.during?.(); return state.summary; } }));

import { renewalFailed, renewalStarts } from "../../auth/renewal-outcome.js";
import { runsAsUsersTry } from "../../auth/users-try.test-helper.js";
import { sessionModelPins } from "../../session/model-pin.js";
import { handleContinueInNewChatRoute } from "./continue-in-new-chat-route.js";

function req(body: unknown): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    headers: {}, socket: { remoteAddress: "127.0.0.1" },
  }) as unknown as IncomingMessage;
}

function res() {
  let payload = "";
  const r = { writeHead: () => r, setHeader: () => r, end: (d?: string) => { payload = d ?? ""; } } as unknown as ServerResponse;
  return { r, body: () => JSON.parse(payload) as Record<string, unknown> };
}

function world(oldCount: number, newCount = 0) {
  const sessions: Record<string, { id: string; messages: Array<{ role: string; content: string }>; updatedAt: number }> = {
    old: { id: "old", messages: Array.from({ length: oldCount }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` })), updatedAt: 0 },
    fresh: { id: "fresh", messages: Array.from({ length: newCount }, () => ({ role: "user", content: "hi" })), updatedAt: 0 },
  };
  const save = vi.fn();
  const ctx = { flushSession: async () => {}, getOrCreateSession: (id: string) => sessions[id], sessionStore: { save } } as never;
  return { sessions, save, ctx };
}

async function post(ctx: never, body: unknown) {
  const out = res();
  const handled = await handleContinueInNewChatRoute("POST", new URL("http://x/api/compact/continue"), req(body), out.r, ctx);
  return { handled, body: out.body() };
}

beforeEach(() => { state.active = false; state.summary = "what was decided"; });

describe("continue in a new chat with a summary", () => {
  it("writes the summary as the new chat's leading system row and leaves the old chat as it was", async () => {
    const w = world(40);
    const { handled, body } = await post(w.ctx, { sessionId: "old", newSessionId: "fresh" });
    expect(handled).toBe(true);
    expect(body).toMatchObject({ ok: true, carried: 40 });
    expect(w.sessions.fresh.messages).toHaveLength(1);
    expect(w.sessions.fresh.messages[0].role).toBe("system");
    expect(w.sessions.fresh.messages[0].content).toContain("what was decided");
    expect(w.sessions.old.messages).toHaveLength(40);
    expect(w.save).toHaveBeenCalledWith(w.sessions.fresh);
  });

  it("refuses while a turn runs, into a chat with messages, or when no summary came back", async () => {
    state.active = true;
    expect((await post(world(40).ctx, { sessionId: "old", newSessionId: "fresh" })).body.ok).toBe(false);
    state.active = false;
    const busy = world(40, 2);
    expect((await post(busy.ctx, { sessionId: "old", newSessionId: "fresh" })).body.ok).toBe(false);
    expect(busy.sessions.fresh.messages).toHaveLength(2);
    state.summary = null;
    const failed = world(40);
    expect((await post(failed.ctx, { sessionId: "old", newSessionId: "fresh" })).body.ok).toBe(false);
    expect(failed.sessions.fresh.messages).toHaveLength(0);
    expect(failed.save).not.toHaveBeenCalled();
  });

  it("says why no summary came back: the sign-in, the network, and never the model", async () => {
    state.summary = null;
    const why = async () => String((await post(world(40).ctx, { sessionId: "old", newSessionId: "fresh" })).body.reason);
    sessionModelPins().set("old", { provider: "codex", model: "gpt-6" });
    expect(await why()).toMatch(/Codex isn't connected\. Connect it in Settings/);
    renewalFailed("codex", new TypeError("fetch failed"));
    expect(await why()).toMatch(/could not be renewed.*internet connection/);
    renewalStarts("codex");
    state.credential = "key";
    const failed = await why();
    expect(failed).toMatch(/internet connection/);
    expect(failed).not.toMatch(/model|expired/);
    sessionModelPins().clear("old");
  });

  it("is the user's own try, so it waits for no renewal", async () => {
    let isTheirs: boolean | undefined;
    state.during = async () => { isTheirs = await runsAsUsersTry(); };
    await post(world(40).ctx, { sessionId: "old", newSessionId: "fresh" });
    state.during = null;
    expect(isTheirs).toBe(true);
  });

  it("rejects the same chat as both ends and a malformed id", async () => {
    expect((await post(world(40).ctx, { sessionId: "old", newSessionId: "old" })).body.error).toBeTruthy();
    expect((await post(world(40).ctx, { sessionId: "old", newSessionId: "../x" })).body.error).toBeTruthy();
  });
});
