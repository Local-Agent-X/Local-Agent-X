// The user inbox over HTTP: the bell's list and the user's answers to it.
//
// GET  /api/inbox               → { items, unread, needsYou }
// POST /api/inbox/read          { id } → mark one read
// POST /api/inbox/read-all      → mark every visible item read
// POST /api/inbox/dismiss       { id } → hide it (soft; see src/inbox/store.ts)
// POST /api/inbox/dismiss-all   → Clear all: hide everything but approvals still waiting
// POST /api/inbox/dismiss-read  → Clear read: the same, for the items already read
// POST /api/inbox/resolve       { id } → the user dealt with it
// POST /api/inbox/act           { id, action: "approve" | "decline" } → answer
//                               an approval (src/inbox/approvals.ts)
//                               or "useful" / "not-useful" → rate an alert that offers it,
//                               or "run-now" → run the scheduled job the item says was missed
// GET  /api/inbox/draft?id=     → a personal agent's open draft: its tool and arguments
// POST /api/inbox/edit          { id, args } → change that draft before answering it
// POST /api/inbox/reply         { id, text } → open (or continue) a chat about
//                               the item, the user's words first (src/inbox/reply.ts)
//
// Every mutation broadcasts `inbox_changed` with the new counts so every open
// tab redraws. The phone's inbox frames (src/chat-ws/inbox-frames.ts) land on
// the same two functions, `mutateInbox` and `actOnInbox`: one path answers an
// item whichever screen the user is on. The agent principal is refused
// outright: the inbox is the user's channel, and an agent that could dismiss or
// resolve items could hide what it was refused, or approve its own parked calls.

import type { RouteHandler, ServerContext } from "../server-context.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import { inboxStore, listInbox, toInboxView, type InboxFrame } from "../inbox/index.js";
import { approveInboxItem, declineInboxItem, draftOf, editApprovalDraft, INBOX_REFUSAL_TEXT, type InboxActResult } from "../inbox/approvals.js";
import { noteDraftAnswer } from "../agents/approval-record.js";
import { answerLiveApproval, liveApprovalOf } from "../inbox/live-approval.js";
import { answerAppChatRequest, appChatRequestOf } from "../inbox/app-chat-approval.js";
import { recordAppChatAnswer } from "../app-runtime/chat-grants.js";
import { getApprovalManager } from "../approval-manager.js";
import { dispatchApprovedCall, resolveApprovedTool } from "../tool-execution/index.js";
import { SecurityLayer } from "../security/index.js";
import { loadFileAccessModeAtLeast } from "../security/layer/index.js";
import { ThreatEngine } from "../threat/threat-engine.js";
import { replyToInboxItem, type InboxReplyResult } from "../inbox/reply.js";
import { getChatHandler } from "../chat-ws/chat-handler.js";
import type { InboxMutation } from "../chat-ws/inbox-frames.js";
import { recordExternalIngestion } from "../data-lineage/external.js";
import { missedJobOf, RUN_NOW } from "../inbox/producers.js";
import { missionRoleRefusal } from "../cron/job-authority.js";
import type { ChannelId } from "../channel-context.js";
import { createLogger } from "../logger.js";
import { EventBus } from "../event-bus.js";

const logger = createLogger("routes.inbox");

type ChangedFrame = Extract<InboxFrame, { type: "inbox_changed" }>;

const MUTATION_PATHS: Record<string, InboxMutation> = {
  "/api/inbox/read": "read",
  "/api/inbox/read-all": "read_all",
  "/api/inbox/dismiss": "dismiss",
  "/api/inbox/resolve": "resolve",
};

const REFUSED_STATUS = { missing: 404, "not-approval": 400, answered: 409, changed: 409, "not-shown": 409 } as const;

/** Tell every tab and device. The frame carries the item's new state when the
 *  answer concerned one item that is still visible (a dismissed one is gone). */
function broadcastChanged(ctx: ServerContext, action: ChangedFrame["action"], id?: string): ChangedFrame {
  const store = inboxStore();
  const stored = id ? store.get(id) : undefined;
  const item = stored && stored.dismissedAt === undefined ? toInboxView(stored) : undefined;
  const frame: ChangedFrame = { type: "inbox_changed", action, ...(id ? { id } : {}), ...(item ? { item } : {}), ...store.counts() };
  ctx.broadcastAll(frame);
  return frame;
}

/** Apply one of the bell's plain answers and broadcast it. Null when no item
 *  has that id (`read_all` needs none). */
export function mutateInbox(ctx: ServerContext, action: InboxMutation, id: string): ChangedFrame | null {
  const store = inboxStore();
  if (action === "read_all") { store.markAllRead(); return broadcastChanged(ctx, action); }
  const applied = action === "read" ? store.markRead(id) : action === "dismiss" ? store.dismiss(id) : store.resolve(id);
  return applied ? broadcastChanged(ctx, action, id) : null;
}

const CLEAR_PATHS: Record<string, "all" | "read"> = {
  "/api/inbox/dismiss-all": "all",
  "/api/inbox/dismiss-read": "read",
};

/** The bell's Clear all and Clear read (store `dismissAll` / `dismissRead`).
 *  Broadcast as a `dismiss` with no id, which every client already reads as
 *  "ask for the list again" (the phone contract's `stale`; the desktop reloads
 *  on any change). */
export function clearInbox(ctx: ServerContext, which: "all" | "read"): ChangedFrame {
  if (which === "all") inboxStore().dismissAll();
  else inboxStore().dismissRead();
  return broadcastChanged(ctx, "dismiss");
}

/** Answer an approval. Approve runs the stored call as the unattended run
 *  would have: its session, role and context, the workspace file-access floor
 *  every unattended run gets (cron runner, ops tools), that session's threat
 *  state. Decline runs nothing. Either answer is broadcast once claimed. */
export async function actOnInbox(ctx: ServerContext, id: string, action: "approve" | "decline"): Promise<InboxActResult> {
  // A copy of a chat's live card answers that card; nothing runs from here
  // (the card's own turn runs the call on the answer).
  if (liveApprovalOf(id)) {
    return answerLiveApproval(id, action === "approve", {
      yesCounts: (approvalId, shown) => getApprovalManager().yesCounts(approvalId, shown),
      resolve: (approvalId, approved, shown) => getApprovalManager().resolveApproval(approvalId, approved, false, shown),
    },
      () => broadcastChanged(ctx, action, id));
  }
  // An app asking to talk to the user's agents: the answer is remembered for
  // that app; nothing runs.
  if (appChatRequestOf(id)) {
    return answerAppChatRequest(id, action === "approve", (appId, approved) => {
      recordAppChatAnswer(appId, approved ? "granted" : "denied");
      ctx.broadcastAll({ type: "settings_changed", settings: { appChatGrants: true } });
    }, () => broadcastChanged(ctx, action, id));
  }
  // A personal agent's draft: the answer is counted for that agent, job and
  // kind of action (agents/approval-record.ts), as the item read when answered.
  const draft = inboxStore().get(id);
  if (action === "decline") {
    const result = declineInboxItem(id);
    if (result.ok) { broadcastChanged(ctx, "decline", id); if (draft) noteDraftAnswer(draft, "declined"); }
    return result;
  }
  const result = await approveInboxItem(id, {
    hasTool: (name) => resolveApprovedTool(name, ctx.allAgentTools) !== undefined,
    onAnswered: () => broadcastChanged(ctx, "approve", id),
    run: (call, itemId, shown) => dispatchApprovedCall(call, itemId, shown, {
      tools: ctx.allAgentTools,
      security: new SecurityLayer(ctx.config.workspace, loadFileAccessModeAtLeast("workspace")),
      toolPolicy: ctx.toolPolicy,
      rbac: ctx.rbac,
      jobProfile: (jobId) => ctx.cronService.get(jobId)?.profile,
      ...(call.sessionId ? { threatEngine: new ThreatEngine(ctx.dataDir, call.sessionId), onEvent: ctx.getActiveOnEvent(call.sessionId) } : {}),
    }),
  });
  if (draft && result.ok && result.resolution === "approved" && !result.waits) noteDraftAnswer(draft, "approved");
  return result;
}

/** A personal agent's draft, read or changed before the user answers it
 *  (inbox/approvals.ts). A change reaches every tab and the phone as a new
 *  item in the old one's place. True when the request was one of these two. */
async function handleDraftRoutes(method: string, url: URL, req: Parameters<RouteHandler>[2], ctx: ServerContext, json: (status: number, data: unknown) => void): Promise<boolean> {
  const reading = method === "GET" && url.pathname === "/api/inbox/draft";
  if (!reading && !(method === "POST" && url.pathname === "/api/inbox/edit")) return false;
  const body = reading ? { id: url.searchParams.get("id") } : await safeParseBody(req);
  if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
  const id = typeof body.id === "string" ? body.id : "";
  if (!id) { json(400, { error: "id is required" }); return true; }
  const result = reading ? draftOf(id) : editApprovalDraft(id, (body as Record<string, unknown>).args);
  if (!result.ok) { json(result.status, { error: result.error }); return true; }
  if (!reading) {
    // The edited draft is an item of its own (store.ts): the old words leave every screen.
    broadcastChanged(ctx, "dismiss", id);
    ctx.broadcastAll({ type: "inbox_item", item: result.item, created: true, ...inboxStore().counts() });
  }
  json(200, { item: result.item, toolName: result.toolName, args: result.args, edited: result.edited });
  return true;
}

/** Rate an item that offers a rating, tell the producer that taught it what
 *  matters (the mail watcher hears `inbox:rated`), and every tab. False when
 *  no item has that id or it cannot be rated. */
export function rateFromInbox(ctx: ServerContext, id: string, rating: "useful" | "not-useful"): boolean {
  const rated = inboxStore().rate(id, rating);
  if (!rated) return false;
  if (rated.key) void EventBus.emit("inbox:rated", { key: rated.key, rating });
  broadcastChanged(ctx, "read", id);
  return true;
}

/** Run the scheduled job the item says was missed, as its Run now does. False when it offers none. */
function runMissedJob(ctx: ServerContext, id: string): boolean {
  const jobId = missedJobOf(id);
  const job = jobId === null ? null : ctx.cronService.get(jobId);
  if (!job) return false;
  mutateInbox(ctx, "resolve", id);
  ctx.cronService.executeJob(job, { manual: true }).catch((e: Error) => logger.warn(`[inbox] missed job ${job.id}: ${e.message}`));
  return true;
}

/** Reply to an item: open (or continue) the chat about it, and tell every tab
 *  the item now links there. One function for the bell and the phone (`from`). */
export async function replyFromInbox(ctx: ServerContext, id: string, text: string, from: ChannelId = "web"): Promise<InboxReplyResult> {
  const result = await replyToInboxItem(id, text, {
    chatExists: (sessionId) => ctx.sessionStore.load(sessionId) !== null,
    createChat: async ({ id: sessionId, title, context }) => {
      const now = Date.now();
      await ctx.saveSession({ id: sessionId, title, messages: [context], createdAt: now, updatedAt: now });
    },
    send: (sessionId, message) => {
      const handler = getChatHandler();
      if (!handler) { logger.warn(`[inbox] reply chat ${sessionId}: the chat runner is not up`); return; }
      void Promise.resolve(handler(sessionId, message, [], { channel: from, typedText: message }))
        .catch((e) => logger.warn(`[inbox] reply chat ${sessionId}: ${(e as Error).message}`));
    },
    markExternal: (sessionId) => recordExternalIngestion(sessionId),
  });
  if (result.ok) broadcastChanged(ctx, "read", id);
  return result;
}

export const handleInboxRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== "/api/inbox" && !url.pathname.startsWith("/api/inbox/")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (role === "agent") { json(403, { error: "The inbox is the user's; only they read and answer it." }); return true; }

  if (method === "GET" && url.pathname === "/api/inbox") { json(200, listInbox()); return true; }
  if (url.pathname === "/api/inbox/draft" || url.pathname === "/api/inbox/edit") {
    if (role !== "operator" && role !== "user") { json(403, { error: "Reading and changing a draft requires operator or user role" }); return true; }
    return handleDraftRoutes(method, url, req, ctx, json);
  }

  const clearing = method === "POST" ? CLEAR_PATHS[url.pathname] : undefined;
  if (clearing) {
    if (role !== "operator" && role !== "user") { json(403, { error: "Answering the inbox requires operator or user role" }); return true; }
    const frame = clearInbox(ctx, clearing);
    json(200, { ok: true, unread: frame.unread, needsYou: frame.needsYou });
    return true;
  }

  const isAct = method === "POST" && url.pathname === "/api/inbox/act";
  const isReply = method === "POST" && url.pathname === "/api/inbox/reply";
  const mutation = method === "POST" ? MUTATION_PATHS[url.pathname] : undefined;
  if (!mutation && !isAct && !isReply) return false;
  if (role !== "operator" && role !== "user") { json(403, { error: "Answering the inbox requires operator or user role" }); return true; }

  let id = "";
  let body: Record<string, unknown> | null = {};
  if (isAct || isReply || mutation !== "read_all") {
    body = await safeParseBody(req);
    if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    id = typeof body.id === "string" ? body.id : "";
    if (!id) { json(400, { error: "id is required" }); return true; }
  }
  if (isReply) {
    const result = await replyFromInbox(ctx, id, typeof body.text === "string" ? body.text : "");
    if (!result.ok) { json(result.refused === "missing" ? 404 : 400, { error: result.refused === "missing" ? `No inbox item ${id}` : "Write something to reply." }); return true; }
    json(200, result);
    return true;
  }
  if (isAct && (body.action === "useful" || body.action === "not-useful")) {
    if (!rateFromInbox(ctx, id, body.action)) { json(404, { error: `No inbox item ${id} that can be rated` }); return true; }
    json(200, { ok: true, ...inboxStore().counts() });
    return true;
  }
  if (isAct && body.action === RUN_NOW) {
    const refusal = missionRoleRefusal(role); // as its Run now on the Missions page
    if (refusal) { json(403, { error: refusal }); return true; }
    if (!runMissedJob(ctx, id)) { json(404, { error: "That scheduled job is gone, or was answered already." }); return true; }
    json(200, { ok: true, ...inboxStore().counts() });
    return true;
  }
  if (isAct) {
    const action = body.action;
    if (action !== "approve" && action !== "decline") { json(400, { error: "action must be approve or decline" }); return true; }
    const result = await actOnInbox(ctx, id, action);
    if (!result.ok) { json(REFUSED_STATUS[result.refused], { error: INBOX_REFUSAL_TEXT[result.refused] }); return true; }
    json(200, { ...result, ...inboxStore().counts() });
    return true;
  }
  const frame = mutateInbox(ctx, mutation!, id);
  if (!frame) { json(404, { error: `No inbox item ${id}` }); return true; }
  json(200, { ok: true, unread: frame.unread, needsYou: frame.needsYou });
  return true;
};
