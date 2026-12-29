// The session summary memory keeps of a chat says which of its messages the
// app sent: written as "User: …", a task from another chat was recalled as
// something the user had said.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryIndex, SessionStore } from "../../memory/index.js";
import { markSentBy, type SentBy } from "../../sent-by.js";
import { makeRunMemBg } from "./memory-bg.js";

vi.mock("../../orchestrator/orchestrator.js", () => ({ MemoryOrchestrator: { getInstance: () => ({ runBackground: () => ({ totalTimeMs: 0 }) }) } }));
vi.mock("../../memory/consolidation-pipeline.js", () => ({ runConsolidation: async () => ({ consolidation: null, reflection: null }) }));
vi.mock("../../memory/universal-index.js", () => ({ getUniversalIndex: () => null }));

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), "lax-memory-bg-sender-")); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

it("names the sender of each message that is not the user's, and leaves the rest as it was", async () => {
  const user = (content: string, by?: SentBy) => markSentBy({ role: "user" as const, content }, by);
  const reply = (content: string) => ({ role: "assistant" as const, content });
  const session = {
    id: "chat-a", title: "harbour", createdAt: Date.now(), updatedAt: Date.now(),
    messages: [
      user("Repaint the poster", { who: "app" }), reply("Repainted."),
      user("[a file note]\nWhich berth floods?", { who: "owner", parts: ["Which berth floods?"] }), reply("Berth two."),
      user("Call me back", { who: "other" }), reply("Noted."),
      user("Thanks"), reply("Sure."),
    ],
  };
  const sessionStore = { list: () => [{ id: "chat-a", title: "harbour", updatedAt: Date.now(), messageCount: 8 }], load: () => session } as unknown as SessionStore;
  const memoryIndex = { atlasLayout: async () => null, recovery: null, snapshotFacts: () => ({ status: "exists", path: "" }) } as unknown as MemoryIndex;
  await makeRunMemBg({ dataDir, sessionStore, memoryIndex })();

  const summary = readFileSync(join(dataDir, "memory", "session-summaries", "chat-a.md"), "utf-8");
  expect(summary.split("## Key Exchanges\n")[1]).toBe([
    "- App (not the user): Repaint the poster", "  Agent: Repainted.",
    "- User: Which berth floods?", "- App (not the user): [a file note]", "  Agent: Berth two.",
    "- Someone else (not the user): Call me back", "  Agent: Noted.",
    "- User: Thanks", "  Agent: Sure.", "",
  ].join("\n"));
});
