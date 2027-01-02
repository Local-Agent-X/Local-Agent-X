// Item builders for each producer. The owners (escalation-core, the session
// bridge observer, the cron executor, the agent-result listener,
// update-service, user-notice) decide WHEN something happened; these decide what the user
// reads, how it dedupes and whether it needs them. A call parked for the
// user's yes has its own builders in approvals.ts.

import { inboxStore, postToInbox, resolveInboxWhere } from "./index.js";
import { boundAgentOf } from "../session/agent-binding.js";
import { quotedName, shownName } from "../tool-execution/card-words.js";
import type { InboxFrom, InboxLink } from "./types.js";

/** Whitespace collapsed to one line, cut at `max` characters. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const LABEL_CHARS = 80;

/** `Background task "build the …"`: a run named by the first line of its task. */
export function runLabel(kind: string, task: string): string {
  const line = task.replace(/<\/?scheduled_task>/g, "").trim().split("\n")[0]?.trim() ?? "";
  return line ? `${kind} "${clip(line, LABEL_CHARS)}"` : kind;
}

/** `Chat from Agent X on Office PC`: a run a peer this machine serves asked
 *  for (tool-execution/who-asked.ts peerAsker), named by who asked and never
 *  by its task, which is the peer's words or the agent's retelling of them. */
export function peerRunLabel(kind: string, asker: string): string {
  return `${kind} from ${asker}`;
}

/** The sentence a card, and a parked call's item, opens with when a peer this
 *  machine serves asked for the work: the app's words and the name the owner
 *  confirmed, so the owner knows whose request they are answering. */
export function peerAskedSentence(asker: string): string {
  return `${asker} asked for this, not you.`;
}

export function inboxAgentEscalation(e: {
  fromAgentId: string;
  fromName: string;
  context: string;
  urgency: "normal" | "high";
  issueId?: string;
}): void {
  postToInbox({
    kind: "agent-message",
    title: e.urgency === "high" ? `${e.fromName} needs you now` : `${e.fromName} needs you`,
    body: e.context,
    needsYou: true,
    link: { agentId: e.fromAgentId, ...(e.issueId ? { issueId: e.issueId } : {}) },
  });
}

/** The agent writing to the user from a run with no chat in front of them
 *  (a reminder from a scheduled mission, a result they asked to be told
 *  about): the notify_user tool. Pinned until they read it and mark it done;
 *  the phone rings for it when they turned on "Your agent writes to you". */
export function inboxAgentNote(n: { title: string; body: string }): boolean {
  return postToInbox({ kind: "agent-message", title: n.title, body: n.body, needsYou: true }) !== null;
}

/**
 * Does a run that ended report in the chat that started it, and so stay out of
 * the inbox? A background task or a spawned agent an agent started from one of
 * the user's chats is told in that chat (the op's announcement, the agent's
 * result row); posting it here as well filled the inbox with every step of an
 * app build, finished and failed alike (2026-12-03). A personal agent's run
 * (its chat or its background runs) is the user's own job and is posted, and
 * so is a run with no chat at all.
 */
export function reportsInItsChat(sessionId: string | undefined): boolean {
  return !!sessionId && boundAgentOf(sessionId) === undefined;
}

export type JobOutcome ="completed" | "partial" | "failed" | "cancelled";

const OUTCOME_PHRASE: Record<JobOutcome, string> = {
  completed: "finished",
  partial: "ended before it was done",
  failed: "failed",
  cancelled: "was cancelled",
};

/**
 * A job that ran without the user watching. Failed and partial runs need
 * them; a finished or cancelled one is informational. `key` makes a replayed
 * terminal event (recovery, a second observer pass) update the same item.
 */
export function inboxJobResult(j: {
  label: string;
  outcome: JobOutcome;
  summary: string;
  key: string;
  link?: InboxLink;
}): void {
  postToInbox({
    kind: "job",
    title: `${j.label} ${OUTCOME_PHRASE[j.outcome]}`,
    body: j.summary,
    needsYou: j.outcome === "failed" || j.outcome === "partial",
    key: j.key,
    ...(j.link ? { link: j.link } : {}),
  });
}

/** Each pause is its own item, and news: the same words again must not fold into one already answered. */
const jobPausedKey = (jobId: string): string => `cron-paused:${jobId}:`;

/**
 * Failures in a row paused a scheduled job (cron/cron-service-execute.ts): it
 * does nothing more on its own until the user resumes it, and for an agent's job
 * that is its triggers too, so they are told once, with where. Resuming it,
 * wherever that is done, answers the item.
 */
export function inboxJobPaused(p: { jobId: string; jobName: string; failures: number; why: string; from?: InboxFrom }): void {
  const resume = p.from
    ? `Until you resume it, neither its schedule nor its triggers start it. Resume it in ${p.from.name}'s settings, or in Scheduled on your phone.`
    : "Until you resume it, its schedule does not start it. Resume it on the Missions page, or in Scheduled on your phone.";
  postToInbox({
    kind: "notice",
    title: `${p.from ? `${p.from.name}'s job` : "Scheduled job"} "${p.jobName}" is paused`,
    body: `It failed ${p.failures} times in a row. The last time: ${p.why}\n\n${resume}`,
    needsYou: true,
    key: `${jobPausedKey(p.jobId)}${Date.now()}`,
    ...(p.from ? { from: p.from } : {}),
  });
}

/** The job is on again, or deleted: the item saying it was paused is answered. */
export function inboxJobPauseOver(jobId: string): void {
  resolveInboxWhere((item) => item.key?.startsWith(jobPausedKey(jobId)) === true);
}

const MISSED_JOB = "cron-missed:";
export const RUN_NOW = "run-now";

/** A one-time scheduled job that will not run by itself any more (cron/held-jobs.ts): the user says whether it still should. */
export function inboxJobMissed(j: { jobId: string; name: string; why: string }): void {
  postToInbox({
    kind: "job", needsYou: true, key: MISSED_JOB + j.jobId,
    title: `Scheduled job "${j.name}" was missed`,
    body: `${j.why} It won't run by itself. If you still want it, press Run now here or on the Missions page.`,
    actions: [{ id: RUN_NOW, label: "Run now" }],
  });
}

/** The record of which jobs wait for their provider was damaged (cron/held-jobs.ts), so none of them catches up. */
export function inboxHeldJobsUnreadable(names: string[], at: string): void {
  postToInbox({
    kind: "notice", needsYou: true, key: `held-jobs-unreadable:${at}`,
    title: "Scheduled jobs that were waiting may not catch up",
    body: "The record of which scheduled jobs wait for their AI provider was damaged and could not be read. Those jobs still run at their next times, but not for the run they missed. " +
      (names.length > 0
        ? `These may be among them: ${names.map(quotedName).join(", ")}. If you still want a missed run, press Run now on the Missions page.`
        : "Which ones they were is not known: the Missions page shows when each job last ran, and has Run now."),
  });
}

/** The job an open missed-job item offers to run. */
export function missedJobOf(itemId: string): string | null {
  const item = inboxStore().get(itemId);
  return item?.key?.startsWith(MISSED_JOB) && !item.resolvedAt ? item.key.slice(MISSED_JOB.length) : null;
}

export function inboxUpdateAvailable(u: { version: string; commit: string; notes: string }): void {
  postToInbox({
    kind: "update",
    title: `Update available: ${u.version}`,
    body: [u.commit ? `Commit ${u.commit}` : "", u.notes].filter(Boolean).join(" — ") || "A newer version is ready to install from Settings.",
    needsYou: false,
    key: `update:${u.version}`,
  });
}

/** The install is current: an open update notice is no longer true. */
export function inboxUpdateCurrent(): void {
  resolveInboxWhere((item) => item.kind === "update");
}

/** A paired phone started an update (src/update-from-phone.ts): whoever is at the
 *  computer reads why the app is about to close. */
export function inboxUpdateFromPhone(runId: string): void {
  postToInbox({
    kind: "notice",
    title: "An update was started from your phone",
    body: "Once it is installed and no work is running, Local Agent X closes and opens again by itself.",
    needsYou: false,
    key: `update-from-phone:${runId}`,
  });
}

const UPDATE_DEPS_KEY = "update-deps-owed";

/** An update landed, but some of its packages are not installed yet
 *  (update-boot-recovery.ts): open until a start finds them all in place. */
export function inboxUpdateDepsOwed(): void {
  postToInbox({
    kind: "notice",
    title: "An update has not finished installing",
    body: "Some components of the last update could not be installed, usually because a file was in use. Local Agent X tries again each time it starts. Quit it completely and start it again; if this is still here afterwards, restart the computer.",
    needsYou: true,
    key: UPDATE_DEPS_KEY,
  });
}

export function inboxUpdateDepsSettled(): void {
  resolveInboxWhere((item) => item.key === UPDATE_DEPS_KEY);
}

/** A one-time notice the app owes the user (a default it changed under them):
 *  recorded durably here, so it is read on whichever screen they open next.
 *  Returns whether the inbox took it. */
const WITHHELD_OUTPUT_CHARS = 8000;

/**
 * The output of a command that worked on a vault secret's value in its own
 * text (tools/shell-secret-env.ts secretManipulation): delivered to the
 * user here, never to the model, scrubbed as every reader's copy is. `key`
 * is the call's, so a background process's updates replace its item.
 */
export function inboxWithheldOutput(o: { key: string; program: string; secrets: string[]; reason: string; exit: string; output: string }): void {
  const body = o.output.length > WITHHELD_OUTPUT_CHARS ? `${o.output.slice(0, WITHHELD_OUTPUT_CHARS)}\n[… ${o.output.length - WITHHELD_OUTPUT_CHARS} more characters]` : o.output;
  postToInbox({
    kind: "notice",
    title: `Output of \`${o.program}\` kept from the agent`,
    body: `${o.reason[0].toUpperCase()}${o.reason.slice(1)} (${o.secrets.join(", ")}), so the agent got only the exit code. ${o.exit}.\n\n${body || "(no output)"}`,
    needsYou: false,
    key: o.key,
  });
}

/** Memory needs the user: a daily snapshot failed its checks, or memory had
 *  to be restored at start (db-backup.ts). `key` keeps one item per cause. */
export function inboxMemoryAlert(a: { key: string; title: string; body: string }): void {
  postToInbox({ kind: "notice", title: a.title, body: a.body, needsYou: true, key: a.key });
}

const lessonKey = (signature: string): string => `lesson:${signature}`;

/**
 * The failure review wrote a lesson for a tool call that keeps failing across
 * chats (server/background-jobs/failure-review.ts). Nothing reaches the agent
 * until the user keeps it, so the item stays until they answer; `key` keeps
 * one item per failure.
 */
export function inboxLessonProposed(l: { signature: string; tool: string; lesson: string; sessions: number }): void {
  postToInbox({
    kind: "notice",
    title: `A lesson is waiting for you: ${l.tool} keeps failing the same way`,
    body: `It failed the same way in ${l.sessions} chats. The note the agent would be shown the next time it happens:\n\n${l.lesson}\n\nKeep or discard it in Settings → Memory → Recurring problems.`,
    needsYou: true,
    key: lessonKey(l.signature),
  });
}

/** The user kept or discarded the lesson: the item asking them is answered. */
export function inboxLessonAnswered(signature: string): void {
  resolveInboxWhere((item) => item.key === lessonKey(signature));
}

const serveAppKey = (requestId: string): string => `mcp-serve-app:${requestId}`;

/**
 * An app on this computer asked to use the user's agent
 * (mcp-serve/app-requests.ts). Nothing is answered here: the owner approves
 * or declines in Settings, where the same words are shown. Pinned until then,
 * or until the request lapses.
 */
export function inboxServeAppRequest(r: { requestId: string; title: string; card: string }): void {
  postToInbox({
    kind: "notice",
    title: r.title,
    body: `${r.card}\n\nApprove or decline it in Settings → Tools & Integrations → This machine as an MCP server.`,
    needsYou: true,
    key: serveAppKey(r.requestId),
  });
}

/** The owner answered the app's request, or it lapsed: the item asking them is done. */
export function inboxServeAppRequestAnswered(requestId: string): void {
  resolveInboxWhere((item) => item.key === serveAppKey(requestId));
}

/**
 * A folder in the app's worktree base that the boot sweep kept because
 * removing it could lose work (src/agency/worktree-unowned.ts). Informational:
 * keyed by the folder, so the same folder kept for the same reason is not
 * raised again, and a new reason raises it anew.
 */
export function inboxWorktreeKept(k: { path: string; reason: string }): boolean {
  return postToInbox({
    kind: "notice",
    title: "A leftover work folder was kept",
    body: `${k.path} was left behind by an earlier run, and it was kept because ${k.reason}. Copy or merge what you need from it, then delete the folder; nothing else will remove it.`,
    needsYou: false,
    key: `worktree-kept:${k.path}`,
  }) !== null;
}

export function inboxUserNotice(n: { id: string; text: string }): boolean {
  return postToInbox({ kind: "notice", title: n.text, body: "", needsYou: false, key: `notice:${n.id}` }) !== null;
}

/** A restart the agent was asked for is over, or could not be made
 *  (src/restart-notify.ts). `title` and `outcome` are the app's own words. `chatId`: the chat that has the report, which the
 *  item opens and the phone rings for; absent, this item is the report. */
export function inboxRestartReport(r: { key: string; title: string; outcome: string; chatId?: string }): boolean {
  return postToInbox({
    kind: "agent-message",
    title: r.title,
    body: r.outcome,
    needsYou: false,
    key: `restart:${r.key}`,
    ...(r.chatId ? { link: { sessionId: r.chatId } } : {}),
  }) !== null;
}

/**
 * Mail the mail watcher judged important (src/server/background-jobs/mail-watch.ts):
 * posted as the agent writing to the user, so it rings the phones that turned
 * on "Your agent writes to you", and a travel change rings through quiet
 * hours. Informational: read is enough. One item per message.
 */
/** The inbox key of a mail alert: the mail watcher counts its rating by it. */
export function mailAlertKey(account: string, messageId: string): string {
  return `mail:${account}:${messageId}`;
}

export function inboxImportantMail(m: {
  account: string; id: string; from: string; subject: string; why: string; travel: boolean;
  /** Which of the user's mailboxes it came to, when they have more than one. */
  mailbox?: string;
}): boolean {
  const sender = m.from.replace(/\s*<[^<>]*>\s*$/, "").trim() || m.from;
  const where = m.mailbox ? ` In your ${m.mailbox} mailbox.` : "";
  return postToInbox({
    kind: "agent-message",
    title: clip(`${sender}: ${m.subject}`, 120),
    body: `${m.why}\n\nFrom ${shownName(m.from)}, ${quotedName(m.subject)}.${where} Ask in chat to read or answer it.`,
    needsYou: false,
    key: mailAlertKey(m.account, m.id),
    // The user says whether it was worth telling them (mail-watch-ratings.ts).
    feedback: "unrated",
    ...(m.travel ? { ringThroughQuietHours: true } : {}),
  }) !== null;
}

/** The morning list of mail that did not need the user right away. */
export function inboxMailDigest(d: { day: string; entries: Array<{ from: string; subject: string }>; skipped: number }): boolean {
  const lines = d.entries.slice(0, 40).map((e) => `• ${clip(e.from.replace(/\s*<[^<>]*>\s*$/, "") || e.from, 40)}: ${clip(e.subject, 80)}`);
  const more = d.entries.length - lines.length + d.skipped;
  const count = d.entries.length + d.skipped;
  return postToInbox({
    kind: "notice",
    title: `Mail digest: ${count} message${count === 1 ? "" : "s"} that didn't need you right away`,
    body: `${lines.join("\n")}${more > 0 ? `\n…and ${more} more` : ""}`,
    needsYou: false,
    key: `mail-digest:${d.day}`,
  }) !== null;
}

/** The mail watcher could not do its job (said at most once a day). */
export function inboxMailWatchProblem(p: { day: string; text: string }): boolean {
  return postToInbox({
    kind: "notice",
    title: "Your mail isn't being checked right now",
    body: `${p.text}\n\nSettings → Account → Watching for you.`,
    needsYou: false,
    key: `mail-watch-problem:${p.day}`,
  }) !== null;
}

/** A model subscription's sign-in died, or is about to (src/auth/refresh.ts).
 *  Pinned until the sign-in is healthy again, which resolves it
 *  (`resolveSignInNotices`); it rings a phone that takes notices, because a
 *  dead sign-in cuts off a user who is away from the computer. Keyed by day,
 *  so the same trouble on a later day is news again rather than a resolved
 *  item's repeat. */
export function inboxSignInProblem(p: { provider: string; label: string; state: "lost" | "ending"; detail: string; day: string }): boolean {
  const title = p.state === "lost"
    ? `${p.label} is signed out`
    : `${p.label}'s sign-in is about to end`;
  const body = p.state === "lost"
    ? `${p.detail}\n\nUntil you sign in again, nothing that runs on ${p.label} works. Settings → AI & Models → sign in to ${p.label}.`
    : `${p.detail}\n\nSign in again soon, while you can, so it doesn't stop while you're away. Settings → AI & Models → sign in to ${p.label}.`;
  return postToInbox({ kind: "notice", title, body, needsYou: true, key: `sign-in:${p.provider}:${p.state}:${p.day}` }) !== null;
}

/** Whether the user was told this sign-in is lost and it has not worked since. Kept over a restart. */
export function signInLostNoticeIsOpen(provider: string): boolean {
  return inboxStore().list().some((item) => !item.resolvedAt && item.key?.startsWith(`sign-in:${provider}:lost:`) === true);
}

/** The paired phone connected an AI (src/routes/ai-connections.ts): said on the
 *  computer, for an owner who did not do it. The phone just did, so it isn't rung. */
export function inboxAiConnectedFromPhone(label: string): void {
  postToInbox({
    kind: "notice", needsYou: false, quiet: true,
    title: `${label} was connected from your phone`,
    body: `Your paired phone signed this computer in to ${label}. If that wasn't you, disconnect it in Settings → AI & Models.`,
  });
}

/** The paired phone disconnected one: said on the computer, as connecting is.
 *  `hasKey`: it still answers, through an API key. */
export function inboxAiDisconnectedFromPhone(label: string, hasKey: boolean): void {
  const now = hasKey
    ? "It is still connected with the API key saved on your computer"
    : "Chats, agents and scheduled jobs that use it don't run until you connect it again or choose another AI";
  postToInbox({
    kind: "notice", needsYou: false, quiet: true,
    title: `${label} was disconnected from your phone`,
    body: `Your paired phone signed this computer out of ${label}. ${now}, in Settings → AI & Models on your computer. Work that was already running on it, such as an app build, may finish first.`,
  });
}

/** The provider's sign-in works again: close its open sign-in notices. */
export function resolveSignInNotices(provider: string): number {
  return resolveInboxWhere((item) => typeof item.key === "string" && item.key.startsWith(`sign-in:${provider}:`));
}

/** Two plans at the same time (src/calendar/notice.ts, the mail watcher):
 *  the agent writing to the user, so it rings the phone. Read is enough. */
export function inboxPlanClash(c: { key: string; title: string; body: string }): boolean {
  return postToInbox({ kind: "agent-message", title: clip(c.title, 140), body: c.body, needsYou: false, key: c.key }) !== null;
}

/** A commitment is coming up (src/server/background-jobs/plan-reminders.ts). */
export function inboxPlanReminder(r: { key: string; title: string; body: string }): boolean {
  return postToInbox({ kind: "agent-message", title: clip(r.title, 140), body: r.body, needsYou: false, key: r.key }) !== null;
}

/** A flight changed (src/server/background-jobs/travel-watch.ts): rings the
 *  phone even in quiet hours. Read is enough. */
export function inboxTravelChange(t: { key: string; title: string; body: string }): boolean {
  return postToInbox({ kind: "agent-message", title: clip(t.title, 140), body: t.body, needsYou: false, key: t.key, ringThroughQuietHours: true }) !== null;
}

/** A reply the user owes or is owed (src/server/background-jobs/mail-followups.ts).
 *  The agent writing to them, so it rings the phone. Read is enough. */
export function inboxFollowUp(f: { key: string; title: string; body: string }): boolean {
  return postToInbox({ kind: "agent-message", title: clip(f.title, 140), body: f.body, needsYou: false, key: f.key }) !== null;
}

/** The app suggesting the user let a personal agent take one kind of action
 *  without asking, after they approved a run of its drafts as written
 *  (src/agents/approval-record.ts). Informational: nothing changes until the
 *  user turns it on in the agent's settings, which is where the item opens. */
export function inboxFreeSuggestion(s: { from: InboxFrom; key: string; doing: string; drafts: string; stillAsks: string; streak: number; chatId: string | null }): boolean {
  const who = [s.from.name, s.from.job].filter(Boolean).join(" · ");
  return postToInbox({
    kind: "notice",
    title: `${who}: let it ${s.doing} without asking?`,
    body: [
      `You approved its last ${s.streak} ${s.drafts} without changing any of them.`,
      `To let it ${s.doing} on its own, open ${s.from.name}'s chat, then the three dots, then Permissions. Nothing changes until you do.`,
      `It would still ask before: ${s.stillAsks}.`,
    ].join("\n\n"),
    needsYou: false,
    key: `free-suggestion:${s.key}`,
    from: s.from,
    ...(s.chatId ? { link: { sessionId: s.chatId } } : {}),
  }) !== null;
}
