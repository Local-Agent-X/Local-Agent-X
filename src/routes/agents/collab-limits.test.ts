// A research collab's members are under the limits of the chat it starts from,
// each on the model the user picked for it: in a private chat, one on a cloud
// model is refused its turn, not handed the question.
import { Readable } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-collab-limits-"));
vi.mock("../../session/collab-run.js", async (load) => ({ ...await load<object>(), runCollab: vi.fn(async () => {}) }));

import { PROVIDERS } from "../../providers/registry.js";
import type { ServerContext } from "../../server-context.js";
import { sessionModelPins } from "../../session/model-pin.js";
import { getSessionPolicy, setSessionPolicy } from "../../session/policy.js";
import { isPrivateSession, markSessionPrivate } from "../../session/private-session.js";
import type { Session } from "../../types.js";
import { handleCollabRoutes } from "./collab.js";

type Args = Parameters<typeof handleCollabRoutes>;

async function membersOf(host: string): Promise<string[]> {
  for (const id of ["anthropic", "xai"] as const) vi.spyOn(PROVIDERS[id].auth, "hasCredential").mockReturnValue(true);
  const saved = new Map<string, Session>();
  const ctx = { config: {}, secretsStore: {}, sessionStore: { load: () => null }, saveSession: async (s: Session) => { saved.set(s.id, s); } } as unknown as ServerContext;
  const body = { sessionId: host, question: "Which battery?", steps: 1, depth: "standard", members: [{ provider: "anthropic", model: "o" }, { provider: "xai", model: "g" }] };
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: {} });
  const res = { status: 0, body: "", writeHead(s: number) { res.status = s; return res; }, end(b?: string) { res.body = b ?? ""; return res; } };
  await handleCollabRoutes("POST", new URL("http://127.0.0.1/api/collab/start"), req as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
  expect(res.status, res.body).toBe(200);
  return [...saved.keys()].filter((id) => id !== host);
}

it("takes them from the chat, and nothing from an ordinary one", async () => {
  markSessionPrivate("chat-collab-limited");
  sessionModelPins().set("chat-collab-limited", { provider: "local", model: "qwen" });
  setSessionPolicy("chat-collab-limited", "read-only");
  const seen = (ids: string[]) => ids.map((id) => [isPrivateSession(id), getSessionPolicy(id).preset, sessionModelPins().get(id)?.model]);
  expect(seen(await membersOf("chat-collab-limited"))).toEqual([[true, "read-only", "o"], [true, "read-only", "g"]]);
  expect(seen(await membersOf("chat-collab-ordinary"))).toEqual([[false, "default", "o"], [false, "default", "g"]]);
});
