/**
 * The memory change log in Settings (memory/fact-events.ts): what changed,
 * who changed it and why, and Undo.
 *
 *   GET  /api/memory/changes?limit=&before=&q=   newest first, without the
 *                                                app's own memory self-test
 *   POST /api/memory/changes/:id/undo            operator only
 */
import type { RouteHandler, ServerContext } from "../server-context.js";
import { jsonResponse } from "../server-utils.js";
import type { FactEvent, FactEventOp } from "../memory/fact-events.js";

type ChangeLog = Pick<ServerContext["memoryIndex"], "memoryChanges">;

/** The most changes read from the log at once. */
const LOG_PAGE = 500;
const EVERY_OP: FactEventOp[] = ["create", "change", "end", "reopen", "delete"];

/**
 * The whole text of the fact the memory self-test saves and removes on a
 * schedule (server/background-jobs/memory-canary.ts). Its log rows carry no
 * mark of their own: the actor is "agent" and no session is kept, so the text
 * the job generates is the only thing that tells them apart.
 */
const SELF_TEST_FACT = /^Internal self-test fact memory-canary-[0-9a-z]+-[0-9a-z]+ \(auto-removed\)$/;

/** A change is the self-test's when every side the log kept is its fact. */
function isSelfTestChange(e: FactEvent): boolean {
  const sides = [e.before, e.after].filter((side) => side !== null);
  return sides.length > 0 && sides.every((side) => SELF_TEST_FACT.test(String(side.content)));
}

/** The newest `limit` changes that are not the self-test's: read on past its
 *  rows, so they never take the place of a real change. */
function listedChanges(log: ChangeLog, limit: number, opts: { contains?: string; beforeId?: number }): FactEvent[] {
  const listed: FactEvent[] = [];
  let beforeId = opts.beforeId;
  for (;;) {
    const page = log.memoryChanges({ limit: LOG_PAGE, contains: opts.contains, beforeId });
    listed.push(...page.filter((e) => !isSelfTestChange(e)));
    if (listed.length >= limit || page.length < LOG_PAGE) return listed.slice(0, limit);
    beforeId = page[page.length - 1].id;
  }
}

function isSelfTestChangeId(log: ChangeLog, id: number): boolean {
  const [event] = log.memoryChanges({ limit: 1, beforeId: id + 1, ops: EVERY_OP });
  return event?.id === id && isSelfTestChange(event);
}

/** What the Settings list shows for one change. */
export function changeView(e: FactEvent): Record<string, unknown> {
  const text = (e.after?.content ?? e.before?.content ?? null) as string | null;
  const was = e.op === "change" && e.before && e.after && e.before.content !== e.after.content ? e.before.content : null;
  return {
    id: e.id,
    factId: e.factId,
    at: e.at,
    op: e.op,
    actor: e.actor ?? "unknown",
    reason: e.reason,
    text,
    was,
    undone: e.undoneBy != null,
    // A fact erased at the user's request keeps no text to bring back.
    undoable: e.undoneBy == null && !(e.op === "delete" && !e.before),
  };
}

export const handleMemoryChangeRoutes: RouteHandler = async (method, url, req, res, ctx, requestRole) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "GET" && url.pathname === "/api/memory/changes") {
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
    const before = parseInt(url.searchParams.get("before") || "", 10);
    const q = url.searchParams.get("q")?.trim() || undefined;
    const items = listedChanges(ctx.memoryIndex, limit, { contains: q, ...(Number.isFinite(before) ? { beforeId: before } : {}) });
    json(200, { items: items.map(changeView) });
    return true;
  }

  const undo = url.pathname.match(/^\/api\/memory\/changes\/(\d+)\/undo$/);
  if (!undo) return false;
  if (method !== "POST") { json(405, { error: "POST only" }); return true; }
  if (requestRole !== "operator") { json(403, { error: "Operator role required" }); return true; }
  const id = Number(undo[1]);
  if (isSelfTestChangeId(ctx.memoryIndex, id)) { json(409, { error: `change #${id} is the app's own memory self-test; there is nothing to undo` }); return true; }
  const result = ctx.memoryIndex.undoMemoryChange(id, "user:undo");
  if (!result.ok) { json(409, { error: result.message }); return true; }
  ctx.broadcastAll({ type: "settings_changed", settings: { memoryChanges: true } });
  json(200, { ok: true, message: result.message, factId: result.factId });
  return true;
};
