// Starting a collab puts the user's question and a note of what is now running in
// the chat. The note is the app's row, never the agent's own words.
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";

vi.mock("../../session/collab-run.js", async (load) => ({ ...await load<object>(), runCollab: vi.fn(async () => {}) }));

import { isAppWritten } from "../../harness-rows.js";
import { PROVIDERS } from "../../providers/registry.js";
import type { ServerContext } from "../../server-context.js";
import type { Session } from "../../types.js";
import { handleCollabRoutes } from "./collab.js";

type Args = Parameters<typeof handleCollabRoutes>;

it("the note under the question is the app's row", async () => {
  for (const id of ["anthropic", "xai"] as const) vi.spyOn(PROVIDERS[id].auth, "hasCredential").mockReturnValue(true);
  const saved = new Map<string, Session>();
  const ctx = {
    config: {}, secretsStore: {}, sessionStore: { load: () => null },
    saveSession: async (s: Session) => { saved.set(s.id, s); },
  } as unknown as ServerContext;
  const body = { sessionId: "chat-collab-note", question: "Which battery?", steps: 1, depth: "standard", members: [{ provider: "anthropic", model: "o" }, { provider: "xai", model: "g" }] };
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} });
  const res = { status: 0, body: "", writeHead(s: number) { res.status = s; return res; }, end(b?: string) { res.body = b ?? ""; return res; } };
  await handleCollabRoutes("POST", new URL("http://127.0.0.1/api/collab/start"), req as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
  expect(res.status, res.body).toBe(200);
  expect(saved.get("chat-collab-note")!.messages.map((m) => [m.role, isAppWritten(m)])).toEqual([["user", false], ["assistant", true]]);
});
