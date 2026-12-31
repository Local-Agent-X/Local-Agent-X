/**
 * Pending notifications queue — surfaces background-op completions to the
 * chat agent on its next turn so the agent narrates them naturally instead
 * of relying on synthetic "1-line ack" messages.
 *
 * Design rationale (per user feedback "agent should read the signal and
 * report in chat"):
 *
 *   The previous design pushed a fake assistant message ("✓ Worker
 *   finished — opId. See agents panel.") into the chat thread. That had
 *   three problems:
 *     1. Brittle frontend rendering — WS could miss the event, cache
 *        could serve stale chat.js, race conditions could drop it.
 *     2. Synthetic messages feel out of place. Users know they aren't
 *        from the agent and can't ask follow-ups about them naturally.
 *     3. Sidebar + chat duplication = clutter.
 *
 *   The agent-narrates-completion pattern is cleaner:
 *     - Sidebar = live state (working / completed) + full output
 *     - Chat = on the user's NEXT turn, the agent's system prompt
 *       includes a `[BACKGROUND]` section with op completions that
 *       finished while the user was idle. The agent weaves them in
 *       naturally if relevant, or just internalizes them as knowledge.
 *
 * Lifecycle:
 *   - bg_op_completed fires → pushPendingNotification(sessionId, payload)
 *   - User sends next message → drainPendingNotifications(sessionId)
 *     returns + clears the queue, prepare-request injects them as a
 *     system message before the LLM call
 *   - Notifications older than 24h are auto-pruned (handles the case
 *     where user never replies — keeps the queue small)
 *   - The queues are written through to disk and read back by the next
 *     process (pending-notification-store.ts): a result waiting for its chat
 *     is not lost to a restart.
 *   - A notification leaves its queue when the turn that read it has recorded
 *     it in the conversation, not when that turn starts. A turn can run for
 *     half an hour, and the record is written as it ends: one taken out at the
 *     start was held nowhere but in that turn, and went with it at a restart.
 */

import { filesChangedList } from "./files-changed-list.js";
import { harnessNotice } from "../context/system-prompt-builder.js";
import { formatCutOffCommands } from "./cut-off-notice.js";
import { loadPendingQueues, savePendingQueues } from "./pending-notification-store.js";

export interface PendingNotification {
  opId: string;
  // `partial`: a succeeded op that stopped at an iteration checkpoint
  // (canonical-loop/checkpoint-stop.ts). Its work is saved but the task is
  // NOT done; `summary` is the PARTIAL line the parent must relay.
  status: "completed" | "partial" | "failed" | "cancelled";
  summary: string;
  filesChanged: string[];
  task: string;             // the original user message that spawned the op
  completedAt: number;      // epoch ms
  // Set once the idle-nudge has proactively announced this completion to the
  // user. The notification stays in the queue (so the agent's next real turn
  // still gets the completion context — a reply like "yes" needs an
  // antecedent), but this flag tells the agent it was already announced so it
  // doesn't re-announce on that turn.
  surfacedViaNudge?: boolean;
  // Set by the agency completion-queue bridge for SUB-AGENT completions.
  // For these, `task` holds the sub-agent's NAME, not a user-submitted task.
  // They are an internal orchestration signal — surfaced to the parent agent
  // on its next turn via the normal drain, but excluded from:
  //   (a) completionHistory — the re-delegation dedup guards in
  //       op_submit_async match on `task`; an agent name in there
  //       false-blocks legitimate new ops and trips the casual-reply guard;
  //   (b) the idle nudge — sub-agent completions are not user-facing
  //       background ops, so no "that op just finished" heads-up.
  subAgent?: boolean;
  // Raw sub-agent id (subAgent notifications only) — lets the system-prompt
  // block point the parent at agent_output(agent_id=...) for the full result
  // (there is no real op behind a sub-agent notification's opId).
  agentId?: string;
  // Set when the op was the harness's own check of a deliverable. Corrected:
  // the follow-up correction landed and `summary` says what changed. Not
  // corrected: `summary` holds the verifier's table and the agent is told to
  // correct the deliverable itself. Never "a task finished"; the history
  // dedup ignores it (its `task` is the parent's).
  // `otherMeasure`: rows where the check's own figure measures something else
  // than the sentence states. Nothing was changed for them; with no mismatch
  // beside them the agent is asked to weigh them, not to correct.
  verification?: { mismatched: number; checked: number; corrected: boolean; otherMeasure?: number };
  // Set when a chat this one started (session_start, session/linked-chat.ts)
  // finished its turn: `task` is that chat's title, `summary` the end of its
  // reply. The user can open it; there is no worker op to query.
  linkedChat?: { sessionId: string; title: string };
  // Set when a tool's own background job ended (a recording's transcription,
  // tools/transcription-notify.ts): `task` names the job, `next` is the call
  // that reads its result. There is no op behind it to query.
  toolJob?: { next: string };
  // Set when the app stopped while a background command this chat started
  // (process_start, or a bash call moved to the background) was still running
  // (tools/cut-off-commands.ts): `task` is the command. It did not finish and
  // nothing started it again, so it is never "a task that finished": the
  // history dedup and the idle nudge ignore it.
  cutOff?: { sessionId: string; ranMs?: number };
  // Set while the turn that was handed this has not yet recorded it
  // (settlePendingNotifications). Never set on what a caller is given.
  handed?: true;
}

let stored: Map<string, PendingNotification[]> | null = null;
/** The queues, read from disk the first time this process asks. */
function live(): Map<string, PendingNotification[]> {
  return (stored ??= loadPendingQueues());
}
// Separate from `queues`: this map tracks recently-completed ops as a guard
// against re-delegation. `queues` gets DRAINED when the user sends a message
// (so the same op isn't narrated twice), but the guard needs to remember
// completions across drains — otherwise the "yo"-after-drain pattern slips
// through and the agent re-spawns a just-finished task.
const completionHistory = new Map<string, PendingNotification[]>();
const TTL_MS = 24 * 60 * 60 * 1000;
const HISTORY_TTL_MS = 30 * 60 * 1000;
const MAX_PER_SESSION = 20;
const MAX_HISTORY_PER_SESSION = 30;

export function pushPendingNotification(sessionId: string, n: PendingNotification): void {
  if (!sessionId) return;
  const queues = live();
  let q = queues.get(sessionId);
  if (!q) { q = []; queues.set(sessionId, q); }
  q.push(n);
  if (q.length > MAX_PER_SESSION) q.splice(0, q.length - MAX_PER_SESSION);

  // Sub-agent completions stay OUT of the dedup history: their `task` is an
  // agent name, and matching new op tasks against it produces false BLOCKs.
  // So does a PARTIAL stop: the way to continue it IS a follow-up op naming
  // the same task, which the "already completed" guard would block.
  if (!n.subAgent && !n.verification && !n.cutOff && n.status !== "partial") {
    let h = completionHistory.get(sessionId);
    if (!h) { h = []; completionHistory.set(sessionId, h); }
    h.push(n);
    if (h.length > MAX_HISTORY_PER_SESSION) h.splice(0, h.length - MAX_HISTORY_PER_SESSION);
  }

  prune();
  savePendingQueues(queues);
}

/** Whether `opId`'s notification is still waiting for the session's next turn. */
export function hasPendingNotification(sessionId: string, opId: string): boolean {
  return !!live().get(sessionId)?.some((n) => n.opId === opId && !n.handed);
}

/**
 * Hand a session's waiting notifications to the turn that is starting. Each is
 * handed once (so the same op doesn't get narrated twice across turns) and
 * stays in the queue, marked, until that turn has recorded it
 * ({@link settlePendingNotifications}). A process that starts finds the marks
 * of the one before it and clears them: those turns ended with it, so what
 * they held is handed to the next turn.
 */
export function drainPendingNotifications(sessionId: string): PendingNotification[] {
  if (!sessionId) return [];
  const queues = live();
  const q = queues.get(sessionId);
  if (!q || q.length === 0) return [];
  // Filter out expired ones first
  const now = Date.now();
  const fresh = q.filter(n => now - n.completedAt < TTL_MS);
  const waiting = fresh.filter(n => !n.handed);
  if (fresh.length === 0) queues.delete(sessionId);
  else queues.set(sessionId, fresh);
  if (waiting.length === 0 && fresh.length === q.length) return [];
  const given = waiting.map((n) => ({ ...n }));
  for (const n of waiting) n.handed = true;
  savePendingQueues(queues);
  return given;
}

/** The turn that was handed these has recorded them in the conversation
 *  (agent-request/completion-carry.ts): they leave the queue. */
export function settlePendingNotifications(sessionId: string, recorded: readonly PendingNotification[]): void {
  if (!sessionId || recorded.length === 0) return;
  const queues = live();
  const q = queues.get(sessionId);
  if (!q) return;
  const left = q.filter(n => !(n.handed && recorded.some(r => r.opId === n.opId && r.completedAt === n.completedAt)));
  if (left.length === q.length) return;
  if (left.length === 0) queues.delete(sessionId);
  else queues.set(sessionId, left);
  savePendingQueues(queues);
}

/** Settle once the conversation that records them is saved (`saved` is that
 *  write's promise). A save that fails settles nothing: they stay queued. */
export function settleWhenSaved(sessionId: string, recorded: readonly PendingNotification[] | undefined, saved: unknown): void {
  if (!recorded || recorded.length === 0) return;
  void Promise.resolve(saved).then(
    () => settlePendingNotifications(sessionId, recorded),
    () => { /* the save's owner reports it; nothing was recorded, so nothing is settled */ },
  );
}

/**
 * Take the reports of the workers `sessionId` started and leave the rest
 * queued. For a turn that is still running (turn-loop/worker-reports.ts): a
 * worker's report is part of the work that turn is doing, while everything
 * else here (a background task, a linked chat, a re-check) is told to the user
 * by the next turn's prompt and the idle notice.
 */
export function takeWorkerReports(sessionId: string): PendingNotification[] {
  const queues = live();
  const q = sessionId ? queues.get(sessionId) : undefined;
  if (!q || q.length === 0) return [];
  const now = Date.now();
  // One already handed to this turn is in its prompt: not a second time.
  const reports = q.filter(n => n.subAgent && !n.handed && now - n.completedAt < TTL_MS);
  if (reports.length === 0) return [];
  const rest = q.filter(n => !n.subAgent || n.handed);
  if (rest.length === 0) queues.delete(sessionId);
  else queues.set(sessionId, rest);
  savePendingQueues(queues);
  return reports;
}

/**
 * Mark a session's fresh notifications as surfaced-via-nudge and return the
 * ones newly marked. Unlike {@link drainPendingNotifications}, this does NOT
 * remove them from the queue — the proactive nudge announces completion to
 * the user, but the agent still needs the completion context on its next
 * real turn (otherwise a reply like "yes" lands with no antecedent and the
 * agent can't tell the op finished). Already-surfaced items are skipped so a
 * second nudge fire doesn't re-announce the same completion.
 */
export function markSurfacedViaNudge(sessionId: string): PendingNotification[] {
  if (!sessionId) return [];
  const queues = live();
  const q = queues.get(sessionId);
  if (!q || q.length === 0) return [];
  const now = Date.now();
  const newly: PendingNotification[] = [];
  for (const n of q) {
    if (now - n.completedAt >= TTL_MS) continue;
    if (n.surfacedViaNudge) continue;
    // Sub-agent completions are internal orchestration — never announce them
    // to the user via a nudge; they surface to the agent on the next drain.
    // A command a restart cut off did not finish: the nudge's "that just
    // finished" would be false for it.
    // One a running turn has been handed is being dealt with by that turn.
    if (n.subAgent || n.cutOff || n.handed) continue;
    n.surfacedViaNudge = true;
    newly.push(n);
  }
  if (newly.length > 0) savePendingQueues(queues);
  return newly;
}

/**
 * Peek (without draining) — used by op_submit_async to detect when an
 * agent is about to re-delegate a task that already completed in the
 * same session. Without this guard, "yo" follow-ups can trigger redundant
 * worker spawns because the agent sees the pending notification and
 * misreads it as "user wants me to do this again."
 *
 * Recency window: 10 min. After that we assume genuine re-runs are intended.
 */
const RECENT_COMPLETION_WINDOW_MS = 10 * 60 * 1000;

export function findRecentCompletionMatching(sessionId: string, candidateTask: string): PendingNotification | null {
  if (!sessionId || !candidateTask) return null;
  const h = completionHistory.get(sessionId);
  if (!h || h.length === 0) return null;
  const now = Date.now();
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const target = norm(candidateTask).slice(0, 120);
  for (const n of h) {
    if (now - n.completedAt > RECENT_COMPLETION_WINDOW_MS) continue;
    const prior = norm(n.task).slice(0, 120);
    if (prior.length < 8 || target.length < 8) continue;
    if (prior.includes(target) || target.includes(prior)) return n;
  }
  return null;
}

export function findAnyRecentCompletion(sessionId: string): PendingNotification | null {
  if (!sessionId) return null;
  const h = completionHistory.get(sessionId);
  if (!h || h.length === 0) return null;
  const now = Date.now();
  for (let i = h.length - 1; i >= 0; i--) {
    if (now - h[i].completedAt <= RECENT_COMPLETION_WINDOW_MS) return h[i];
  }
  return null;
}

// Summary preview length passed to the agent. The agent gets just enough to
// classify the result and offer the right next action ("want a summary?",
// "want a diff?"). The full summary is held in the op artifact and pulled on
// demand via op_status. Keeping this small is the single strongest constraint
// against the "dump the whole report unprompted" failure mode.
const SUMMARY_PREVIEW_CHARS = 180;

/** Format pending notifications as a system-prompt-injectable block. */
export function formatNotificationsForSystemPrompt(notifications: PendingNotification[]): string {
  if (notifications.length === 0) return "";
  const reworks = notifications.filter(n => n.verification);
  const cutOff = notifications.filter(n => n.cutOff);
  const finished = notifications.filter(n => !n.verification && !n.cutOff);
  return [
    finished.length ? formatFinishedOps(finished) : "",
    reworks.length ? formatVerificationRework(reworks) : "",
    cutOff.length ? harnessNotice("BACKGROUND COMMANDS CUT OFF BY A RESTART", formatCutOffCommands(cutOff)) : "",
  ].filter(Boolean).join("\n\n");
}

/** The harness re-checked the agent's last deliverable against its sources.
 *  Either the correction already landed (say what changed, in a line, if it
 *  comes up) or it could not be made and the agent corrects the work itself. */
function formatVerificationRework(items: PendingNotification[]): string {
  const corrected = items.filter(n => n.verification!.corrected);
  const toWeigh = items.filter(n => !n.verification!.corrected && n.verification!.mismatched === 0 && (n.verification!.otherMeasure ?? 0) > 0);
  const toCorrect = items.filter(n => !n.verification!.corrected && !toWeigh.includes(n));
  const parts: string[] = [];
  if (corrected.length) {
    parts.push(harnessNotice("FIGURES IN YOUR DELIVERABLE WERE CORRECTED",
      `An independent re-check of your last deliverable found figures that did not match their sources, and a correction has already been applied to the file. Nothing is left to do.\n` +
      `- If the user has not been told (no ALREADY ANNOUNCED mark below), add ONE sentence at the end of your reply saying which figures were corrected.\n` +
      `- If they ask, say what changed from the list below in a sentence or two. Never paste it.\n` +
      `- Do not re-check, re-run or re-submit anything.\n\n` +
      corrected.map(n => `For: "${n.task.slice(0, 160)}${n.task.length > 160 ? "..." : ""}" — corrected ${n.verification!.mismatched} of ${n.verification!.checked} checked values.\n${n.summary}` +
        (n.surfacedViaNudge ? `\n   [ALREADY ANNOUNCED to the user in a heads-up. Do not repeat it unless asked.]` : "")).join("\n\n")));
  }
  if (toCorrect.length) {
    parts.push(harnessNotice("YOUR DELIVERABLE HAS DISCREPANCIES",
      `An independent re-check of the figures in your last deliverable against their sources found values that do not match, and no automatic correction could be made. This is your own work to correct, not a task that finished.\n` +
      `- Correct each mismatched value in the deliverable from the independent source in the table (edit the file; re-fetch the source if the table is not enough).\n` +
      `- Then tell the user in ONE sentence what you corrected. Never paste the table.\n` +
      `- If a value cannot be settled (sources disagree, or the source is gone), say which and ask the user which to keep.\n` +
      `- A row marked "different measure" is not a mismatch: the check's figure counts something else than your sentence. Do not copy it in.\n` +
      `- Do not re-run the whole task, and do not submit a new op for it.\n\n` +
      toCorrect.map(n => `For: "${n.task.slice(0, 160)}${n.task.length > 160 ? "..." : ""}" — ${n.verification!.mismatched} of ${n.verification!.checked} checked values do not match.\n${n.summary}` +
        (n.surfacedViaNudge ? `\n   [ALREADY ANNOUNCED: the user was told these could not be corrected automatically and asked whether to go through them. If their message accepts, correct the deliverable now; if it declines, leave it.]` : "")).join("\n\n")));
  }
  if (toWeigh.length) {
    parts.push(harnessNotice("A CHECK OF YOUR DELIVERABLE FOUND FIGURES IT COULD NOT COMPARE",
      `An independent re-check of your last deliverable could not compare some figures like for like: its own figure measures something else than your sentence states (the rows marked "different measure" say what). Nothing in the file was changed.\n` +
      `- Do not copy the check's number in: it counts a different thing, and your sentence would then be wrong.\n` +
      `- For each such row decide: your sentence stands as written, or it should say what it measured, or the figure needs measuring again. Edit the file only for the last two.\n` +
      `- If you changed the file, tell the user in ONE sentence what you changed. Never paste the table.\n` +
      `- Do not re-run the whole task, and do not submit a new op for it.\n\n` +
      toWeigh.map(n => `For: "${n.task.slice(0, 160)}${n.task.length > 160 ? "..." : ""}" — ${n.verification!.otherMeasure} value${n.verification!.otherMeasure === 1 ? "" : "s"} the check measured differently.\n${n.summary}`).join("\n\n")));
  }
  return parts.join("\n\n");
}

function formatFinishedOps(notifications: PendingNotification[]): string {
  const lines = notifications.map(n => {
    const partial = n.status === "partial";
    const statusEmoji = n.status === "completed" ? "✓" : partial ? "◐" : n.status === "failed" ? "✗" : "⊘";
    // A partial's summary IS the PARTIAL line (checkpoint-stop.ts
    // describeCheckpointStop, parked-calls.ts describeParkedCalls) — the instruction the agent must act on, not a
    // result to preview — so it is shown whole, never truncated.
    const statusPhrase = partial ? "ended unfinished" : n.status;
    if (n.subAgent) {
      // Sub-agent completion (agency completion-queue bridge): `task` holds
      // the agent's NAME, not a user task — don't label it "Original task",
      // and point at agent_output (there is no real op behind its opId).
      const preview = partial ? n.summary : n.summary.slice(0, SUMMARY_PREVIEW_CHARS);
      const truncatedNote = !partial && n.summary.length > SUMMARY_PREVIEW_CHARS
        ? ` …[truncated — ${n.summary.length} chars total; full result via agent_output(agent_id="${n.agentId ?? n.opId}") if needed]`
        : "";
      return (
        `${statusEmoji} Sub-agent \`${n.task.slice(0, 80)}\` ${statusPhrase}.\n` +
        `   ${partial ? "" : "Result: "}${preview}${truncatedNote}`
      );
    }
    if (n.linkedChat) {
      return (
        `${statusEmoji} The chat "${n.linkedChat.title.slice(0, 80)}" you started ${n.status === "completed" ? "finished its turn" : statusPhrase}. ` +
        `The user can open it from the chat list; it keeps its own history.
` +
        `   Its reply ended: ${n.summary.slice(0, SUMMARY_PREVIEW_CHARS)}`
      );
    }
    if (n.toolJob) {
      return (
        `${statusEmoji} ${n.task.slice(0, 120)}: ${statusPhrase}. ${n.summary.slice(0, SUMMARY_PREVIEW_CHARS)}\n` +
        `   Next: ${n.toolJob.next}`
      );
    }
    const filesLine = n.filesChanged.length > 0
      ? ` (changed ${n.filesChanged.length} file${n.filesChanged.length === 1 ? "" : "s"}: ${filesChangedList(n.filesChanged)})`
      : "";
    const preview = partial ? n.summary : n.summary.slice(0, SUMMARY_PREVIEW_CHARS);
    const truncatedNote = !partial && n.summary.length > SUMMARY_PREVIEW_CHARS
      ? ` …[full summary withheld — ${n.summary.length} chars total; available via op_status(op_id="${n.opId}") if user asks]`
      : "";
    const nudgedNote = n.surfacedViaNudge
      ? `\n   [ALREADY ANNOUNCED to the user via a proactive heads-up ("…that op just finished. Want me to walk through what landed?"). Do NOT re-announce it. If the user's current message is accepting that offer ("yes", "sure", "go ahead"), proceed directly with the next action (walkthrough/diff/summary). Otherwise don't bring it up again unless they ask.]`
      : "";
    return (
      `${statusEmoji} Background op \`${n.opId}\` ${statusPhrase}${filesLine}.\n` +
      `   Original task: "${n.task.slice(0, 160)}${n.task.length > 160 ? "..." : ""}"\n` +
      `   ${partial ? "" : "Preview: "}${preview}${truncatedNote}${nudgedNote}`
    );
  });
  const anyPartial = notifications.some(n => n.status === "partial");
  return harnessNotice("BACKGROUND COMPLETIONS",
    `${notifications.length} op${notifications.length === 1 ? "" : "s"} finished while the user was idle.\n` +
    `Worker ops you (or auto-delegate) submitted earlier have finished. The work IS DONE` +
    (anyPartial ? ` — EXCEPT any ◐ entry marked "ended unfinished".\n\n` : `.\n\n`) +
    (anyPartial
      ? `**◐ UNFINISHED entries**: that op is NOT done. Its work is saved, but it ended before the task was done (the PARTIAL line says why). Tell the user plainly that it is unfinished — never present it as complete — and offer to continue it (a follow-up op_submit_async whose task names what was already done) or to leave it. When the line says calls are waiting for the user's approval, tell them that instead: the calls are in their inbox. The "already completed" duplicate guard does not apply to it.\n\n`
      : "") +
    `**HOW TO SURFACE — STRICT FORMAT (this is a hard contract, not a suggestion):**\n` +
    `- **One short sentence acknowledging it's done** + **one short sentence offering the next action**. That is the entire mention. Two sentences max.\n` +
    `- **NEVER paste the preview text into your reply.** Never paste the summary, never paraphrase a paragraph of it, never list the files changed unless the user asks. The preview below is for YOUR understanding only — it tells you what the work was so you can offer the right next action.\n` +
    `- **Pick the next-action offer based on output type**: text/research → "want me to summarize the key findings?"; code/edits → "want a diff?"; long doc → "want me to drop it as a PDF?"; small fix → just "anything else?".\n` +
    `- **If the user is mid-conversation about something else**: append the two-sentence ack at the END of your normal reply. Example: "...and that's how trade winds form. Quick heads up — the research op finished. Want me to summarize the findings?" The ack is a tail, not a takeover.\n` +
    `- **If the user's message is itself about the op** ("did it work?", "how'd it go?"): you can give a slightly longer acknowledgment but still no full paste — paraphrase in 1-2 sentences and offer the full output.\n` +
    `- **Failed status**: same brief format. "The X op hit an error — want me to look at what went wrong?" Don't dump the error stack.\n\n` +
    `**Other rules:**\n` +
    `- **DO NOT call op_submit_async / agent_spawn / build_app for any task that's already in the list below.** The work is DONE. If your impulse is to "kick it off," resist — surface the existing result instead. The op-tools will auto-block obvious duplicates, but don't even try.\n` +
    `- **Do NOT re-verify the work.** No reading files, grepping, browsing to "check." The worker already executed.\n` +
    `- **Do NOT redo the work yourself.** If the result looks off, ask the user before re-running.\n` +
    `- **Short user messages ("yo", "hey", "ok", "thx") are NOT requests to re-run work.** They're just the user reconnecting. Acknowledge briefly + offer to surface the completed result.\n` +
    `- **"failed" can be a misclassification** — if the preview describes concrete changes, trust the work happened; mention "failed" only if the preview shows nothing landed.\n\n` +
    lines.join("\n\n")
  );
}

function prune(): void {
  const now = Date.now();
  const queues = live();
  for (const [sid, q] of queues) {
    const fresh = q.filter(n => now - n.completedAt < TTL_MS);
    if (fresh.length === 0) queues.delete(sid);
    else if (fresh.length !== q.length) queues.set(sid, fresh);
  }
  for (const [sid, h] of completionHistory) {
    const fresh = h.filter(n => now - n.completedAt < HISTORY_TTL_MS);
    if (fresh.length === 0) completionHistory.delete(sid);
    else if (fresh.length !== h.length) completionHistory.set(sid, fresh);
  }
}
