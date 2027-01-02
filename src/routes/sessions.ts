import type { SessionSummary } from "../broker-transport/vendor/index.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { listActiveChatIds, listWaitingChatIds } from "../chat-ws/broadcast.js";
import { isHarnessRow } from "../harness-rows.js";
import { join } from "node:path";
import type { RouteHandler } from "../server-context.js";
import { isValidSessionId, safeErrorMessage, safeParseBody, jsonResponse } from "../server-utils.js";
import { importSession } from "../session/export.js";
import { handleSessionReadRoutes } from "./session-read.js";
import { handleSessionContextRoute } from "./session-context.js";
import { displayCopy, displaySnippet } from "../session/display-copy.js";
import { isExcludedFromSessionSummaries } from "../memory/synthetic-sessions.js";
import { senderOf, summaryLines } from "../memory/message-sender.js";
import { handleSessionBranchRoutes } from "./session-branches.js";
import { isListedChat } from "../session/remove.js";
import { handleSessionRemovalRoutes } from "./session-remove.js";
import { agentBindings, isStandingChat } from "../session/agent-binding.js";
import { roomStore } from "../rooms/room-store.js";
import { fileChat } from "../session/file-chat.js";
import type { LastReply } from "../session/last-reply.js";

/** A chat in the list. `activity`: what it is doing as the list is read, which the
 *  `active_chats` frame then keeps current: an approval card waits in it, a turn runs
 *  in it, or neither. */
export type ListedChat = SessionSummary & LastReply & { activity: "approval" | "working" | "idle" };

/** A hit of the cross-session search: where in which chat the text was found. */
export interface SessionSearchHit {
  sessionId: string;
  title: string;
  matches: Array<{ role: string; snippet: string; index: number }>;
}

/**
 * Chats whose messages contain `query` (already lowercased): the newest 100
 * listed chats are scanned, up to 20 chats are returned, each with its first
 * five matches and a snippet around each.
 */
export function searchSessions(store: Parameters<RouteHandler>[4]["sessionStore"], query: string): SessionSearchHit[] {
  // Same hiding as the chat lists (one predicate — synthetic-sessions.ts):
  // a search hit on a cron-/dream-/eval_/skill-review- transcript opens as
  // a fake chat the sidebar refuses to list. Filter BEFORE the slice(0,100)
  // scan budget so hidden transcripts can't crowd out real ones. ide- stays
  // searchable — live user chats with their own surface.
  const allSessions = store.list().filter(isListedChat);
  const results: SessionSearchHit[] = [];
  for (const meta of allSessions.slice(0, 100)) {
    const session = store.load(meta.id);
    if (!session) continue;
    const matches: Array<{ role: string; snippet: string; index: number }> = [];
    for (let i = 0; i < session.messages.length; i++) {
      const m = session.messages[i];
      const snippet = displaySnippet(m, query);
      if (snippet !== null) matches.push({ role: m.role as string, snippet, index: i });
    }
    if (matches.length > 0) {
      results.push({ sessionId: meta.id, title: session.title, matches: matches.slice(0, 5) });
    }
    if (results.length >= 20) break;
  }
  return results;
}

/**
 * PATCH /api/sessions/<id>: rename a chat (`title`), or file it under a project
 * (`projectId`, null to take it out). Saving a listed chat tells every device
 * its list changed (server/session-helpers.ts).
 */
async function patchSession(id: string, req: Parameters<RouteHandler>[2], ctx: Parameters<RouteHandler>[4]): Promise<[status: number, data: unknown]> {
  if (!isValidSessionId(id)) return [400, { error: "Invalid session ID" }];
  const { title, projectId } = (await safeParseBody(req)) ?? {};
  if (title === undefined && projectId === undefined) return [400, { error: "title (string) or projectId (string, or null for none) required" }];
  if (title !== undefined && typeof title !== "string") return [400, { error: "title must be a string" }];
  if (projectId !== undefined && projectId !== null && typeof projectId !== "string") return [400, { error: "projectId must be a string, or null for none" }];
  if (!ctx.sessionStore.load(id)) return [404, { error: "Session not found" }];
  const project = typeof projectId === "string" ? ctx.projectStore.get(projectId) : null;
  if (typeof projectId === "string" && !project) return [404, { error: "Project not found" }];
  // The page reads the list back after a move; behind a queued save it would
  // still name the old project, so the move is saved before this answers.
  const refused = projectId !== undefined ? await fileChat(ctx, id, project) : null;
  if (refused) return [409, { error: refused }];
  // The live copy, the one a running turn saves: changing a copy read from
  // disk lasted only until the chat's next save wrote the old values back.
  const session = ctx.getOrCreateSession(id);
  if (title !== undefined) {
    session.title = title;
    session.updatedAt = Date.now();
    void ctx.saveSession(session);
  }
  return [200, { ok: true, id, title: session.title, projectId: session.projectId ?? null, ...(session.filedAt ? { filedAt: session.filedAt } : {}) }];
}

export const handleSessionRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // List sessions
  if (method === "GET" && url.pathname === "/api/sessions") {
    // Hide system sessions (dream, cron, IDE, eval, skill-review) from the
    // sidebar. Eval sessions are dry-run throwaways from /api/eval/run —
    // surfacing one lets the UI adopt it and route a real message into a
    // dry-run turn (silent no-op reported as success).
    // App IDE chats (ide-<appId>) are listed: they are code sessions, and the
    // sidebar's Code side shows them under their app (session/mode.ts). Their
    // `mode` says which side; the chat side never shows them.
    // Chats the user deleted are left out too: kept on disk, gone from every list (session/remove.ts).
    const all = ctx.sessionStore.list();
    // Typed as the phone's row so a renamed field fails here, not in the phone's drawer.
    // A personal agent's standing chat says whose it is, so the phone files it under the agent;
    // a room says which room it is (rooms/room-store.ts), so the phone lists it with the agents.
    const bindings = agentBindings();
    const rooms = new Map(roomStore().list().map((room) => [room.chatId, room.id]));
    const waiting = new Set(listWaitingChatIds());
    const working = new Set(listActiveChatIds());
    const visible: ListedChat[] = all.filter(isListedChat).map((row) => {
      const binding = bindings.get(row.id);
      const roomId = rooms.get(row.id);
      const listed: ListedChat = { ...row, activity: waiting.has(row.id) ? "approval" : working.has(row.id) ? "working" : "idle" };
      if (roomId) return { ...listed, roomId };
      return binding && isStandingChat(binding) ? { ...listed, agentId: binding.agentId } : listed;
    });
    json(200, visible);
    return true;
  }

  // Cross-session search
  if (method === "GET" && url.pathname === "/api/sessions/search") {
    const query = (url.searchParams.get("q") || "").toLowerCase().trim();
    if (!query || query.length < 2) { json(400, { error: "Query too short" }); return true; }
    const results = searchSessions(ctx.sessionStore, query);
    json(200, { results, query });
    return true;
  }

  // Get session summaries
  if (method === "GET" && url.pathname === "/api/sessions/summaries") {
    const summaryDir = join(ctx.dataDir, "memory", "session-summaries");
    if (!existsSync(summaryDir)) { json(200, { summaries: [] }); return true; }
    // Filter internal scratch (dream-/cron-/eval_/skill-review-) here too,
    // not just at the writer: summaries written before memory-bg learned to
    // skip synthetic sessions are still on disk. The predicate matches
    // filenames (`cron-x.md`) as well as raw ids. ide- summaries are real
    // user memory and stay served.
    const files = readdirSync(summaryDir).filter(f => f.endsWith(".md") && !isExcludedFromSessionSummaries(f));
    const summaries = files.map(f => {
      const content = readFileSync(join(summaryDir, f), "utf-8");
      const id = f.replace(".md", "");
      const titleMatch = content.match(/^# (.+)$/m);
      return { id, title: titleMatch?.[1] || id, summary: displayCopy(content).slice(0, 500) };
    });
    json(200, { summaries });
    return true;
  }

  // Sessions made from another: fork, a started chat (session-branches.ts)
  if (await handleSessionBranchRoutes(method, url, req, res, ctx)) return true;

  // Auto-summarize stale sessions
  if (method === "POST" && url.pathname === "/api/sessions/auto-summarize") {
    const allSessions = ctx.sessionStore.list();
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    // Same seam as memory-bg's summarizer: internal scratch never becomes a
    // session summary (this writer shares the dir the memory index ingests).
    const stale = allSessions.filter(s => s.updatedAt < cutoff && s.messageCount > 4 && !isExcludedFromSessionSummaries(s.id));
    const summaries: Array<{ id: string; title: string; summary: string }> = [];
    const summaryDir = join(ctx.dataDir, "memory", "session-summaries");
    mkdirSync(summaryDir, { recursive: true });
    for (const meta of stale.slice(0, 20)) {
      const summaryFile = join(summaryDir, `${meta.id}.md`);
      if (existsSync(summaryFile)) continue;
      const session = ctx.sessionStore.load(meta.id);
      if (!session) continue;
      // Masked before each line is cut, and stored so: half a key is not recognizable.
      const userMsgs = session.messages.filter(m => m.role === "user" && typeof m.content === "string" && !isHarnessRow(m));
      const assistMsgs = session.messages.filter(m => m.role === "assistant" && typeof m.content === "string");
      const topicLines = userMsgs.slice(0, 5).map(m => summaryLines(String(m.content), senderOf(m, String(m.content)), 120, displayCopy));
      const assistLines = assistMsgs.slice(0, 3).map(m => `- Agent: ${displayCopy(String(m.content)).split("\n")[0]?.slice(0, 120)}`);
      const summary = `# ${session.title}\n\nDate: ${new Date(session.createdAt).toISOString().split("T")[0]}\nMessages: ${session.messages.length}\n\n## Key Topics\n${topicLines.join("\n")}\n\n## Key Responses\n${assistLines.join("\n")}`;
      writeFileSync(summaryFile, summary, "utf-8");
      summaries.push({ id: meta.id, title: session.title, summary });
    }
    json(200, { ok: true, summarized: summaries.length, total: stale.length, summaries });
    return true;
  }

  // How full a chat's context is, and whether it can be compacted.
  if (await handleSessionContextRoute(method, url, req, res, ctx)) return true;

  // Reading one stored session out: its export, its messages page by page.
  if (await handleSessionReadRoutes(method, url, req, res, ctx)) return true;

  if (method === "POST" && url.pathname === "/api/sessions/import") {
    try {
      const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
      json(200, await importSession(body as unknown as string)); return true;
    } catch (e) { json(400, { error: safeErrorMessage(e) }); return true; }
  }

  // Rename a chat, or move it into or out of a project
  if (method === "PATCH" && url.pathname.startsWith("/api/sessions/")) {
    json(...await patchSession(url.pathname.split("/").pop()!, req, ctx));
    return true;
  }

  // Get session — UI projection by default (drops tool rows + tool_calls so
  // chat.js renders the conversation cleanly). Pass `?view=raw` for the
  // rich form (debug/admin/replay only). Model-side code paths
  // (`prepareAgentRequest`, `seedOpMessages`) never call this endpoint —
  // they read the rich session directly via the session store.
  if (method === "GET" && url.pathname.startsWith("/api/sessions/")) {
    const id = url.pathname.split("/").pop()!;
    if (!isValidSessionId(id)) { json(400, { error: "Invalid session ID" }); return true; }
    const raw = url.searchParams.get("view") === "raw";
    await ctx.flushSession(id);
    // Read time (server clock), taken before the read: a client echoes it as
    // subscribe's historyAsOf so the chat replay skips a turn this history
    // already holds (chat-ws/replay.ts).
    const asOf = Date.now();
    const session = ctx.getOrCreateSession(id);
    // Stored as the model saw it: masked here, as the live stream masks it.
    if (raw) { json(200, displayCopy(session)); return true; }
    // Whether this machine holds the chat: an unknown id also answers 200 with
    // an empty "New Chat", which getOrCreateSession caches, so only a message
    // or a saved log counts. Messages first: a turn's may not be saved yet.
    const exists = session.messages.length > 0 || ctx.sessionStore.load(id) !== null;
    json(200, { ...displayCopy(ctx.sessionStore.projectForUI(session)), asOf, exists });
    return true;
  }

  // Delete, erase, start fresh (session-remove.ts).
  return handleSessionRemovalRoutes(method, url, req, res, ctx, role);
};
