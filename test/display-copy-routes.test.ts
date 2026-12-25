// Stored chat content is what the model saw, credentials included. The live
// stream masks it on its way to a client, so every route that reads it back
// must too, through the one function. The routes that touch a stored session
// are listed here; a new one fails until it is, with its answer.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../src/server-context.js";
import type { Session } from "../src/types.js";
import { mockJsonRequest, mockResponse } from "./helpers/http-mocks.js";
import { displayCopy, displaySnippet } from "../src/session/display-copy.js";

const ROUTES = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "routes");
const KEY = "ghp_" + "a1B2".repeat(10);

/** Every route file that reads stored chats or runs. `copy`: it returns their
 *  content, through displayCopy. Otherwise, why nothing of it needs masking. */
const READERS: Record<string, "copy" | string> = {
  "sessions.ts": "copy",
  "session-read.ts": "copy",
  "chat-tool-call.ts": "copy",
  "app-chat.ts": "copy",
  "settings/security.ts": "copy",
  "runs.ts": "copy",
  "agents/history.ts": "copy",
  "bridges/cron/runs.ts": "copy",
  "artifacts.ts": "returns the files and links a chat made, which open only if they are whole",
  "agents/collab.ts": "returns the question typed on its card and counts, never a reply",
  "agents/orchestrator.ts": "reads which folder the chat works in",
  "agents/own-copy.ts": "reads which folder the chat works in",
  "agents/personal.ts": "reads whether the chat exists and how many messages it has",
  "agents/work-claims.ts": "reads chat names",
  "settings/android.ts": "reads chat names",
  "inbox.ts": "reads whether the chat exists",
  "session-folder.ts": "reads which folder the chat works in",
  "sessions-fork.ts": "copies the stored rows into a new chat and returns its id",
  "sessions-start.ts": "reads whether the chat exists",
  "chat/compact-route.ts": "rewrites the stored rows and returns counts",
  "chat/continue-in-new-chat-route.ts": "writes a summary into the new chat and returns counts",
  "chat/retract-route.ts": "rewrites the stored rows and returns counts",
  "chat/run-chat-turn/orchestrator.ts": "the turn itself: what the model is sent",
  "chat/run-chat-turn/orphaned-turn.ts": "the turn itself: writes stored rows",
};
const READS = /sessionStore\s*\.\s*(?:load|loadForUI|projectForUI|list)\b|getOrCreateSession\(|readSessionLog|projectSessionForUI|session-summaries|agentRunStore\s*\.\s*(?:list|get)\b|readTrace\(|cronService\.listHistory\(/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [join(dir, e.name)] : []));
}

describe("routes that read stored chats", () => {
  it("are all listed, and those that return their content use the display copy", () => {
    const found = files(ROUTES).filter((f) => READS.test(readFileSync(f, "utf8"))).map((f) => relative(ROUTES, f).split("\\").join("/"));
    expect(found.sort()).toEqual(Object.keys(READERS).sort());
    for (const [file, answer] of Object.entries(READERS)) {
      if (answer === "copy") expect(readFileSync(join(ROUTES, file), "utf8"), file).toMatch(/\bdisplayCopy\(/);
    }
  });

  const stored = (): Session => ({
    id: "chat-keys", title: "keys", createdAt: 1, updatedAt: 2, compactionCheckpoint: { summary: `earlier: ${KEY}`, coversThrough: 1 },
    messages: [
      { role: "user", content: "find the needle" },
      { role: "assistant", content: `needle ${KEY}`, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: `echo ${KEY}` }) } }] },
      { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: `out ${KEY}` }] },
      { role: "assistant", content: [{ type: "text", text: `blocks ${KEY}` }] },
    ],
  });

  it.each([
    ["the tool call card", "../src/routes/chat-tool-call.js", "handleChatToolCallRoute", "/api/chat-tool-call?session=chat-keys&call=c1", "echo "],
    ["the search", "../src/routes/sessions.js", "handleSessionRoutes", "/api/sessions/search?q=needle", "needle "],
    ["the raw view", "../src/routes/sessions.js", "handleSessionRoutes", "/api/sessions/chat-keys?view=raw", "earlier: "],
    ["the history export", "../src/routes/settings/security.js", "handleExportRoutes", "/api/history/chat-keys", "blocks "],
  ])("%s masks every shape of content, and leaves the stored chat alone", async (_name, module, handler, path, kept) => {
    const session = stored();
    const before = JSON.stringify(session);
    const ctx = {
      flushSession: vi.fn(async () => {}), getOrCreateSession: () => session,
      sessionStore: { load: () => session, list: () => [{ id: session.id, title: session.title, updatedAt: 2, messageCount: 4 }] },
    } as unknown as ServerContext;
    const cap = mockResponse();
    const route = ((await import(module)) as Record<string, (...args: unknown[]) => Promise<boolean>>)[handler];
    expect(await route("GET", new URL(`http://test${path}`), mockJsonRequest({}), cap.res, ctx, "operator")).toBe(true);
    expect(cap.status).toBe(200);
    expect(cap.body).toContain(kept);
    expect(cap.body).not.toContain(KEY);
    expect(JSON.stringify(session)).toBe(before);
  });
});

describe("displayCopy", () => {
  it("leaves the user's own message, and masks one named so inside a tool's arguments", () => {
    const own = { role: "user", content: `use ${KEY}` };
    expect(displayCopy(own)).toBe(own);
    expect(JSON.stringify(displayCopy(own, { userWords: "masked" }))).not.toContain(KEY);
    expect(JSON.stringify(displayCopy({ role: "assistant", _tools: [{ args: { role: "user", content: KEY } }] }))).not.toContain(KEY);
  });

  it("cuts a snippet after masking, so no half key shows", () => {
    const content = `${"x".repeat(60)} ${KEY} needle`;
    const snippet = displaySnippet({ role: "assistant", content }, "needle");
    expect(snippet).toContain("needle");
    expect(snippet).not.toMatch(/a1B2/);
    expect(displaySnippet({ role: "assistant", content }, "a1b2a1b2")).not.toMatch(/a1B2/);
    expect(displaySnippet({ role: "assistant", content }, "absent")).toBeNull();
  });
});
