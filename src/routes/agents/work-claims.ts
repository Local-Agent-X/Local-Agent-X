/**
 * Who is working on what, for the user's screens (ADR 0007 §4, §6).
 *
 *   GET /api/work-claims — every holder working now or between messages
 *   (chats and workers): the areas it claims and its state. One that has
 *   finished is not listed: a finished worker sat in the list for two hours
 *   with nothing to open or clear.
 *   With `?session=<id>`, also `others`: the agents working in that chat's
 *   project, each flagged when it is in that chat's own files, for the pill
 *   and the banner in its window.
 *
 * Which agents overlap each other is not in a row. That is the agents' to
 * settle and they are told where it happens (the writer in its tool result,
 * the orchestrator by a wake, the merge by its overlap report: ADR 0007 §2,
 * §5, §7). Listed for the owner, it was a warning about work they had not
 * handed out and could do nothing with (2026-12-24). The one overlap a row
 * carries is `clashesWithMe`: another agent in the files of the chat the
 * user is driving.
 *
 * Open tabs are told to re-read it by a `work_claims_changed` frame whenever
 * a holder changes in this process; the panel also re-reads on a timer, which
 * covers a worker in a child process and a state that changes with time alone
 * (working → between messages → finished).
 */
import { basename } from "node:path";
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse } from "../../server-utils.js";
import { holderNamesFrom, namedHolders, onSameErrand, sameBuild, setClaimsChangedListener, type HolderNames, type HolderView } from "../../agency/work-claims.js";
import { areasOf, reposOfSession } from "../../agency/other-agents-block.js";
import { normRepoPath, repoPathsOverlap } from "../../agency/path-overlap.js";
import { handleOwnCopyRoutes, ownCopyView } from "./own-copy.js";
import { handleOrchestratorRoutes, orchestratorView } from "./orchestrator.js";

export interface WorkClaimRow {
  sessionId: string;
  opId: string | null;
  kind: HolderView["kind"];
  displayName: string;
  /** What a chat was asked, in the user's words. Empty for a worker: its
   *  task is a brief one agent wrote for another, and its first line is
   *  whatever that agent opened with ("How this harness works (not part of
   *  the problem): your harne", on every row of a campaign, 2026-12-24). */
  task: string;
  state: HolderView["state"];
  /** The folder it writes, by name: a worktree or the project folder. */
  folder: string;
  areas: string[];
}

function overlaps(a: HolderView, b: HolderView): boolean {
  return a.claims.some((x) => b.claims.some((y) => repoPathsOverlap(normRepoPath(x.path), normRepoPath(y.path))));
}

function claimsConflict(a: HolderView, b: HolderView): boolean {
  return a.sessionId !== b.sessionId && a.repoKey === b.repoKey && a.state !== "recent" && b.state !== "recent"
    && !onSameErrand(a.sessionId, b.sessionId) && !sameBuild(a, b) && overlaps(a, b);
}

function shownTask(h: HolderView): string {
  if (h.kind === "worker") return "";
  // A holder named by its task's first line would say it twice.
  return h.task.replace(/^[#>\s]+/, "").startsWith(h.displayName) ? "" : h.task;
}

function rowOf(h: HolderView): WorkClaimRow {
  return {
    sessionId: h.sessionId,
    opId: h.opId ?? null,
    kind: h.kind,
    displayName: h.displayName,
    task: shownTask(h),
    state: h.state,
    folder: basename(h.checkout),
    areas: areasOf(h),
  };
}

export function workClaimRows(names?: HolderNames): WorkClaimRow[] {
  return namedHolders(names).map(rowOf);
}

/** The sessions on the other end of a Code-mode handoff with `sessionId`: the
 *  chat it was forked from, and the sessions forked from it. */
export function handoffPartnersOf(sessionId: string, sessions: ReadonlyArray<{ id: string; forkedFrom?: string }>): Set<string> {
  const partners = new Set<string>();
  for (const s of sessions) {
    if (s.forkedFrom === sessionId) partners.add(s.id);
    if (s.id === sessionId && s.forkedFrom) partners.add(s.forkedFrom);
  }
  return partners;
}

/** The other agents working in the repos `sessionId` works in, each flagged
 *  when its claims overlap that session's: the strip a chat window shows. A
 *  run that has ended (`recent`) is not changing anything any more, and
 *  workers of one build are the build's to merge (work-claims.ts sameBuild). A
 *  handoff partner is left out while it is only between messages: the chat
 *  that handed its work to this Code session is done with it, and listing it
 *  read as a second agent the user never started (2026-12-03). One that is
 *  working again is listed. */
export function othersInProjectOf(sessionId: string, names?: HolderNames, handoffPartners: ReadonlySet<string> = new Set()): Array<WorkClaimRow & { clashesWithMe: boolean }> {
  const all = namedHolders(names);
  const mine = all.filter((h) => h.sessionId === sessionId);
  const repos = new Set(reposOfSession(sessionId, mine));
  const here = all.filter((h) => repos.has(h.repoKey) && h.state !== "recent");
  return here
    .filter((h) => h.sessionId !== sessionId && !(handoffPartners.has(h.sessionId) && h.state !== "active"))
    .map((h) => ({ ...rowOf(h), clashesWithMe: mine.some((m) => claimsConflict(h, m)) }));
}

export const handleWorkClaimRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (await handleOwnCopyRoutes(method, url, req, res, ctx, role)) return true;
  if (await handleOrchestratorRoutes(method, url, req, res, ctx, role)) return true;
  if (method !== "GET" || url.pathname !== "/api/work-claims") return false;
  const session = url.searchParams.get("session");
  const sessions = ctx.sessionStore.list();
  const names = holderNamesFrom(sessions);
  const holders = workClaimRows(names).filter((row) => row.state !== "recent");
  const forChat = session
    ? { others: othersInProjectOf(session, names, handoffPartnersOf(session, sessions)), ownCopy: ownCopyView(ctx, session, names), orchestrator: orchestratorView(ctx, session, sessions) }
    : {};
  jsonResponse(res, 200, { holders, ...forChat }, req);
  return true;
};

/** Tell open tabs when a holder changes. Called once at boot. */
export function wireWorkClaimsBroadcast(): void {
  setClaimsChangedListener(() => void import("../../chat-ws/index.js")
    .then(({ broadcastAll }) => broadcastAll({ type: "work_claims_changed" }))
    .catch(() => { /* no socket server (a child process, a test) */ }));
}
