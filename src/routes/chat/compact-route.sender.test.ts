// The digest Compact falls back to when no model answers says which of the
// chat's messages the user did not write.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

vi.mock("../../context-manager/compaction.js", async (original) => ({
  ...(await original<typeof import("../../context-manager/compaction.js")>()), summarizeOldMessages: async () => null,
}));

import { SessionStore } from "../../memory/session-store.js";
import { markSentBy, type SentBy } from "../../sent-by.js";
import type { ServerContext } from "../../server-context.js";
import { handleCompactRoute } from "./compact-route.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-compact-sender-")); vi.stubEnv("LAX_DATA_DIR", dir); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

it("marks them, and leaves the user's own as they were", async () => {
  const user = (content: string, by?: SentBy) => markSentBy({ role: "user" as const, content }, by);
  const reply = { role: "assistant" as const, content: "Done." };
  const store = new SessionStore(dir);
  store.save({
    id: "chat-a", title: "harbour", createdAt: 1, updatedAt: 1,
    messages: [
      user("Repaint the\nposter", { who: "app" }), reply, user("[a file note]\nWhich berth floods?", { who: "owner", parts: ["Which berth floods?"] }), reply,
      user("Yes, print it", { who: "button" }), reply, user("What is this?\nA pasted log", { who: "owner", parts: ["What is this?", "<pasted_content>A pasted log</pasted_content>"] }), reply, user("Thanks", { who: "owner" }), reply,
      ...Array.from({ length: 40 }, () => [user("next"), reply]).flat(),
    ],
  });
  const session = store.load("chat-a")!;
  const ctx = { flushSession: async () => {}, getOrCreateSession: () => session, sessionStore: store } as unknown as ServerContext;
  let sent = "";
  const res = { writeHead: () => res, setHeader: () => res, end: (d?: string) => { sent = d ?? ""; } } as unknown as ServerResponse;
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ sessionId: "chat-a" }))]), { headers: {}, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
  await handleCompactRoute("POST", new URL("http://x/api/compact"), req, res, ctx);
  expect(JSON.parse(sent)).toMatchObject({ ok: true });
  const digest = store.load("chat-a")!.compactionCheckpoint!.summary.split("\n").slice(0, 12);
  expect(digest).toEqual([
    "[sent by the app, not the user] Repaint the poster", "[Agent] Done.",
    "[user] Which berth floods?", "[sent by the app, not the user] [a file note]", "[Agent] Done.",
    "[chosen by the user with a button] Yes, print it", "[Agent] Done.",
    "[user] What is this?", "[pasted by the user, not written by them] A pasted log", "[Agent] Done.",
    "[User] Thanks", "[Agent] Done.",
  ]);
});
