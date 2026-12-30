// The report of a restart the agent was asked for (restart, apply_update).
//
// A process can't message you AFTER it restarts itself — the messenger dies in
// the restart. So who asked is written to a marker when they ask: the restart
// can wait hours for running work, and the app may go down another way first.
// The NEW server, once it listens, works out what it came back as and reports
// it where the request was made: a messaging app's chat over its bridge (once
// that has reconnected), an app chat (desktop, phone, a spoken turn) as a row
// the app writes in it. A request with no chat of the owner's behind it (a
// scheduled job, a worker, a caller's thread) is reported in the inbox.
//
// Once each: a row carries an id and an inbox item a key, so a crash part-way
// repeats neither. A bridge can't be asked what it already sent, so a send is
// noted before it is made and never made twice; one whose end is not known is
// reported in the inbox instead.
//
// If NO server ever boots (a broken build), there's no report — but the desktop
// crash-loop breaker surfaces the recovery screen, and the sandbox gate makes
// that rare.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { getLaxDir } from "./lax-data-dir.js";
import { createLogger } from "./logger.js";
import { formatForChannel } from "./channel-formatter.js";
import { isUserChat } from "./chat-ws/app-message.js";
import { inboxRestartReport } from "./inbox/producers.js";
import { getWhatsAppBridgeInstance } from "./whatsapp-bridge/index.js";
import {
  getMessagingBridge,
  getMessagingChannelDefinition,
  isMessagingChannelId,
  parseMessagingSessionTarget,
  type MessagingChannelId,
} from "./session/channel-registry.js";
import { sessionIdOf } from "./tool-execution/internal-args.js";
import { readInterruptedUpdate } from "./update-interrupted.js";
import { atomicWriteFileSync } from "./util/json-store.js";

const logger = createLogger("restart-notify");

/** Where a restart is reported. `target`: a bridge's chat id or phone, an app
 *  chat's session id, or "owner" for the inbox. */
export interface RestartReportTarget {
  channel: MessagingChannelId | "chat" | "inbox";
  target: string;
}

/** What the restart was for. Commits as long as whoever wrote them had them. */
export interface RestartRequest {
  reason: string;                        // "pick up new code"
  update?: { from: string; to: string }; // the update it finishes
  commit?: string;                       // a plain restart: the source when it was asked for
}

export interface RestartNotice extends RestartReportTarget, RestartRequest {
  /** Which request this is, whenever it was made. Absent on one an older version stored. */
  id?: string;
  requestedAt: number;  // ms epoch: when it was asked for, then when it went down
  /** requestedAt + budget; a boot past this took longer than expected. Absent
   *  while the restart waits, and for good when the app went down another way. */
  deadlineMs?: number;
  /** When the first server after it listened. Absent: that restart is still to come. */
  backAt?: number;
  /** A bridge is being handed it. Still set at a boot: whether it went out is not known. */
  sending?: true;
}

function markerPath(): string { return join(getLaxDir(), "restart-notify.json"); }

const isNotice = (value: unknown): value is RestartNotice => {
  const n = value as RestartNotice | null;
  return !!n && (isMessagingChannelId(n.channel) || n.channel === "chat" || n.channel === "inbox")
    && typeof n.target === "string" && n.target !== "" && typeof n.reason === "string"
    && Number.isFinite(n.requestedAt);
};

/** The restarts still to report. One is stored as itself, as every version has. */
function readNotices(): RestartNotice[] {
  try {
    const value = JSON.parse(readFileSync(markerPath(), "utf-8")) as unknown;
    return (Array.isArray(value) ? value : [value]).filter(isNotice);
  } catch { return []; }
}

function saveNotices(notices: readonly RestartNotice[]): boolean {
  try {
    const path = markerPath();
    if (notices.length > 0) atomicWriteFileSync(path, JSON.stringify(notices.length === 1 ? notices[0] : notices));
    else if (existsSync(path)) unlinkSync(path);
    return true;
  } catch (e) {
    logger.warn(`[restart-notify] could not write marker: ${(e as Error).message}`);
    return false;
  }
}

const keyOf = (n: RestartNotice): string => n.id ?? `${n.channel}:${n.target}:${n.requestedAt}`;
const sameNotice = (a: RestartNotice, b: RestartNotice): boolean => keyOf(a) === keyOf(b);

/** Put `next` in place of the stored notice it is, or drop that when null. */
function replaceNotice(n: RestartNotice, next: RestartNotice | null): boolean {
  return saveNotices(readNotices().flatMap((stored) => (!sameNotice(stored, n) ? [stored] : next ? [next] : [])));
}

/** Where a call's restart is reported: the chat the request came in on, named by its session id. */
export function resolveNotifyTarget(args: Record<string, unknown>): RestartReportTarget {
  const sessionId = sessionIdOf(args) ?? "";
  const messaging = parseMessagingSessionTarget(sessionId);
  if (messaging) return messaging;
  if (isUserChat(sessionId) || sessionId.startsWith("ide-")) return { channel: "chat", target: sessionId };
  return { channel: "inbox", target: "owner" };
}

const waits = (n: RestartNotice): boolean => n.backAt === undefined;

/** Have the restart about to be asked for reported to whoever `args` came from. Returns
 *  where, in words; null when that could not be stored, so no report will come. */
export function askForRestartReport(args: Record<string, unknown>, request: RestartRequest): string | null {
  const where = resolveNotifyTarget(args);
  const notices = readNotices();
  // One report a chat for one restart; the one that can say whether the update
  // is in says more. What an earlier restart still owes the chat is another.
  const same = notices.find((n) => waits(n) && n.channel === where.channel && n.target === where.target);
  if ((request.update || !same?.update) && !saveNotices([...notices.filter((n) => n !== same), { ...where, ...request, id: randomUUID(), requestedAt: Date.now() }])) return null;
  if (where.channel === "chat") return "in this chat";
  return where.channel === "inbox" ? "in the inbox" : `on ${getMessagingChannelDefinition(where.channel).displayName}`;
}

/** The restart happens now, by `restart`: the clock of every report that waits
 *  for it starts. One that could not be made (false) is reported as that. */
export function restartAndReport(budgetMs: number, restart: () => boolean): void {
  const now = Date.now();
  saveNotices(readNotices().map((n) => (waits(n) ? { ...n, requestedAt: now, deadlineMs: now + budgetMs } : n)));
  if (restart()) return;
  logger.warn("[restart-notify] the desktop app could not be asked to restart");
  // A bridge that is not connected gets it once it is; a start before that, by
  // whatever way, reports what is true then.
  const notMade = readNotices().filter(waits).map(({ deadlineMs: _none, ...n }): RestartNotice => n);
  saveNotices([...readNotices().filter((n) => !waits(n)), ...notMade]);
  for (const n of notMade) up?.outcomes.set(keyOf(n), { title: "Local Agent X could not be restarted", text: notMadeOutcome(n) });
  void Promise.all(notMade.map(deliver)).catch((e: Error) => logger.warn(`[restart-notify] not reported: ${e.message}`));
}

function notMadeOutcome({ update }: RestartNotice): string {
  const now = update
    ? `The update${update.to ? ` to ${update.to}` : ""} is installed, but it is not running until Local Agent X restarts.`
    : "It is still running as it was.";
  return `⚠️ Local Agent X could not be restarted: the desktop app did not take the request. ${now}`;
}

const short = (commit: string): string => commit.slice(0, 7);

function tookWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds}s`;
  return seconds < 7200 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} hours`;
}

/** What is known at boot: the commit in place, whether it holds the update's
 *  (null: git can't tell), and whether boot recovery undid the update
 *  (update-interrupted.ts). */
interface FoundAtBoot { commit: string | null; includes: boolean | null; interrupted: boolean }

function timeWords({ requestedAt, deadlineMs, backAt }: RestartNotice): string {
  if (deadlineMs === undefined || backAt === undefined) return "";
  const took = tookWords(backAt - requestedAt);
  return backAt > deadlineMs ? ` That took ${took}, longer than expected.` : ` (${took})`;
}

export function restartOutcome(n: RestartNotice, { commit, includes, interrupted }: FoundAtBoot): string {
  const time = timeWords(n);
  if (!n.update) {
    if (!commit || !n.commit || commit.startsWith(n.commit)) return `✅ Local Agent X is back up.${time}`;
    return `⚠️ Local Agent X is back up, on ${short(commit)}. It was on ${short(n.commit)} when the restart was asked for.${time}`;
  }
  const { from, to } = n.update;
  const update = to ? `the update to ${to}` : "the update";
  if (to && commit?.startsWith(to)) return `✅ Local Agent X is back up, updated to ${to}.${time}`;
  if (commit && includes) return `✅ Local Agent X is back up, updated to ${to} (now on ${short(commit)}, which includes it).${time}`;
  if (from && commit ? commit.startsWith(from) : interrupted) {
    return `⚠️ Local Agent X is back up, on the version it had before${from ? ` (${from})` : ""}. ${update.replace("the", "The")} was ${interrupted ? "interrupted and " : ""}undone and is not installed.${time}`;
  }
  if (!commit) return `⚠️ Local Agent X is back up after ${update}, but which version is running could not be read.${time}`;
  if (includes === false) return `⚠️ Local Agent X is back up, on ${short(commit)}, which does not include ${update}.${time}`;
  return `Local Agent X is back up, on ${short(commit)}. Whether that includes ${update} could not be checked.${time}`;
}

export interface RestartReportDeps {
  /** Adds the app's row to a chat, once by its id; false when the chat is gone or was deleted (server/session-helpers.ts appendAssistantRowOnce). */
  addRow: (chatId: string, content: string, rowId: string) => Promise<boolean>;
  /** The source commit in place (update-service.ts sourceCommit). */
  runningCommit: () => Promise<string | null>;
  /** Whether that source holds this commit; null when it can't be told (update-service.ts sourceIncludes). */
  includesCommit: (commit: string) => Promise<boolean | null>;
}

/** Set once this server listens: what it found each stored restart came back
 *  as, and those it could not make. Never stored: a report still owed at a later start says what is true then. */
let up: { addRow: RestartReportDeps["addRow"]; outcomes: Map<string, { title: string; text: string }> } | null = null;

/** The server listens: work out what each restart came back as, and report it. */
export async function reportRestart({ addRow, runningCommit, includesCommit }: RestartReportDeps): Promise<void> {
  const now = Date.now();
  const owed = readNotices().map(({ sending, ...n }): RestartNotice => ({ ...n, ...(sending ? { channel: "inbox" } : {}), backAt: n.backAt ?? now }));
  // Before anything is awaited: a restart asked for from here on is another one.
  if (owed.length > 0) saveNotices(owed);
  const outcomes = new Map<string, { title: string; text: string }>();
  const commit = owed.length > 0 ? await runningCommit() : null;
  const undone = readInterruptedUpdate()?.targetVersion;
  for (const n of owed) {
    const to = n.update?.to;
    const text = restartOutcome(n, { commit, includes: to ? await includesCommit(to) : null, interrupted: !!to && !!undone?.startsWith(to) });
    outcomes.set(keyOf(n), { title: "Local Agent X is back up", text });
  }
  up = { addRow, outcomes };
  await Promise.all(owed.map(deliver));
}

/** A bridge connected: send what is owed there, unless the server is not up yet (reportRestart then sends it). */
export async function sendRestartPingIfPending(connected: MessagingChannelId): Promise<void> {
  await Promise.all(readNotices().filter((n) => n.channel === connected).map(deliver));
}

async function deliver(n: RestartNotice): Promise<void> {
  const outcome = up?.outcomes.get(keyOf(n));
  if (!up || !outcome || n.sending) return;
  const text = n.update ? outcome.text : `${outcome.text} Restart reason: ${n.reason}`;
  // The inbox is recalled from any chat: it gets the app's words, never the reason a chat gave.
  const tellInbox = (chatId?: string) => inboxRestartReport({ key: n.id ?? `${n.requestedAt}:${n.target}`, title: outcome.title, outcome: outcome.text, chatId });
  if (n.channel === "inbox") {
    if (tellInbox()) replaceNotice(n, null);
  } else if (n.channel === "chat") {
    const inChat = await up.addRow(n.target, text, `restart-report-${n.id ?? `${n.requestedAt}-${n.target}`}`);
    // The inbox item is what rings the phone; without the row it is the report.
    if (tellInbox(inChat ? n.target : undefined) || inChat) replaceNotice(n, null);
  } else {
    if (!await isConnected(n.channel)) return;
    // Another connect may have sent it, or be sending it, by now.
    if (!readNotices().some((stored) => sameNotice(stored, n) && !stored.sending)) return;
    if (!replaceNotice(n, { ...n, sending: true })) return;
    const sent = await sendOnBridge(n.channel, n.target, text).catch((e: Error) => {
      logger.warn(`[restart-notify] ping on ${n.channel} failed: ${e.message}`);
      return false;
    });
    if (sent || tellInbox()) replaceNotice(n, null);
  }
}

async function isConnected(channel: MessagingChannelId): Promise<boolean> {
  return (await getMessagingBridge(channel)?.getStatus())?.state === "connected";
}

async function sendOnBridge(channel: MessagingChannelId, target: string, text: string): Promise<boolean> {
  const wire = formatForChannel(text, channel).join("\n\n");
  if (channel !== "whatsapp") return await getMessagingBridge(channel)?.sendMessage(target, wire) ?? false;
  const bridge = getWhatsAppBridgeInstance();
  if (!bridge) return false;
  // Restart/update pings are owner-self-chat — address the @lid thread the
  // owner actually uses, not phone@s.whatsapp.net (which doesn't deliver).
  const ownerPhone = ((await bridge.getStatus()).phone || "").replace(/\D/g, "");
  return ownerPhone && target.replace(/\D/g, "") === ownerPhone ? bridge.sendToOwner(wire) : bridge.sendMessage(target, wire);
}

/** Test seam: the process ends, and what is in memory with it. */
export function _resetRestartReportsForTest(): void {
  up = null;
}
