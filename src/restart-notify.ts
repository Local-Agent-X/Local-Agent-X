// The report of a restart the agent was asked for (restart, apply_update).
//
// A process can't message you AFTER it restarts itself — the messenger dies in
// the restart. So who asked is written to a marker before going down, and the
// NEW server, once it listens, works out what it came back as and reports it
// where the request was made: a messaging app's chat over its bridge (once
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
  requestedAt: number;  // ms epoch
  deadlineMs: number;   // requestedAt + budget; a boot past this took longer than expected
  /** What the first server that listened found. Set once: a later boot reports that, not itself. */
  outcome?: string;
  /** A bridge is being handed it. Still set at a boot: whether it went out is not known. */
  sending?: true;
}

function markerPath(): string { return join(getLaxDir(), "restart-notify.json"); }

const isNotice = (value: unknown): value is RestartNotice => {
  const n = value as RestartNotice | null;
  return !!n && (isMessagingChannelId(n.channel) || n.channel === "chat" || n.channel === "inbox")
    && typeof n.target === "string" && n.target !== "" && typeof n.reason === "string"
    && Number.isFinite(n.requestedAt) && Number.isFinite(n.deadlineMs);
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

const sameNotice = (a: RestartNotice, b: RestartNotice): boolean =>
  a.channel === b.channel && a.target === b.target && a.requestedAt === b.requestedAt;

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

/** Who asked, until the restart they wait for goes down: one can wait hours for running work, and others join it. */
const asked = new Map<string, RestartReportTarget & RestartRequest>();

/** Have the restart about to be asked for reported to whoever `args` came from. Returns where, in words. */
export function askForRestartReport(args: Record<string, unknown>, request: RestartRequest): string {
  const where = resolveNotifyTarget(args);
  const key = `${where.channel}:${where.target}`;
  // One report a chat; the one that can say whether the update is in says more.
  if (request.update || !asked.get(key)?.update) asked.set(key, { ...where, ...request });
  if (where.channel === "chat") return "in this chat";
  return where.channel === "inbox" ? "in the inbox" : `on ${getMessagingChannelDefinition(where.channel).displayName}`;
}

/** The restart goes down now: leave the new server everyone it owes a report. */
export function writeRestartNotices(budgetMs: number): void {
  const now = Date.now();
  const due = [...asked.values()].map((a): RestartNotice => ({ ...a, requestedAt: now, deadlineMs: now + budgetMs }));
  asked.clear();
  // One an earlier restart still owes, its bridge down since, is kept.
  const owed = readNotices().filter((n) => !due.some((d) => d.channel === n.channel && d.target === n.target));
  saveNotices([...owed, ...due]);
}

const short = (commit: string): string => commit.slice(0, 7);

function tookWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds}s`;
  return seconds < 7200 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} hours`;
}

/** What came back, from what is known at boot: the version in place, and
 *  whether boot recovery undid this update (update-interrupted.ts). */
export function restartOutcome(n: RestartNotice, found: { now: number; commit: string | null; interrupted: boolean }): string {
  const { commit } = found;
  const took = tookWords(found.now - n.requestedAt);
  const time = found.now > n.deadlineMs ? ` That took ${took}, longer than expected.` : ` (${took})`;
  if (!n.update) {
    if (!commit || !n.commit || commit.startsWith(n.commit)) return `✅ Local Agent X is back up.${time}`;
    return `⚠️ Local Agent X is back up, on ${short(commit)}. It was on ${short(n.commit)} when the restart was asked for.${time}`;
  }
  const { from, to } = n.update;
  if (commit?.startsWith(to)) return `✅ Local Agent X is back up, updated to ${to}.${time}`;
  if (found.interrupted || (from && commit?.startsWith(from))) {
    return `⚠️ Local Agent X is back up, on the version it had before${from ? ` (${from})` : ""}. The update to ${to} was ${found.interrupted ? "interrupted and " : ""}undone and is not installed.${time}`;
  }
  if (commit) return `⚠️ Local Agent X is back up, on ${short(commit)}, not on ${to}, the version the update installed.${time}`;
  return `⚠️ Local Agent X is back up after the update to ${to}, but which version is running could not be read.${time}`;
}

export interface RestartReportDeps {
  /** Adds the app's row to a chat, once by its id; false when the chat is gone or was deleted (server/session-helpers.ts appendAssistantRowOnce). */
  addRow: (chatId: string, content: string, rowId: string) => Promise<boolean>;
  /** The source commit in place (update-service.ts sourceCommit). */
  runningCommit: () => Promise<string | null>;
}

/** Set once this server listens and every stored notice has its outcome. */
let up: RestartReportDeps | null = null;

/** The server listens: settle what each restart came back as, and report it. */
export async function reportRestart(deps: RestartReportDeps): Promise<void> {
  if (readNotices().length > 0) {
    const commit = await deps.runningCommit();
    const undone = readInterruptedUpdate()?.targetVersion;
    const now = Date.now();
    saveNotices(readNotices().map(({ sending, ...n }) => ({
      ...n,
      ...(sending ? { channel: "inbox" as const } : {}),
      outcome: n.outcome ?? restartOutcome(n, { now, commit, interrupted: !!n.update && !!undone?.startsWith(n.update.to) }),
    })));
  }
  up = deps;
  await Promise.all(readNotices().map((n) => deliver(n, deps)));
}

/** A bridge connected: send what is owed there, unless the server is not up yet (reportRestart then sends it). */
export async function sendRestartPingIfPending(connected: MessagingChannelId): Promise<void> {
  const deps = up;
  if (!deps) return;
  await Promise.all(readNotices().filter((n) => n.channel === connected).map((n) => deliver(n, deps)));
}

async function deliver(n: RestartNotice, deps: RestartReportDeps): Promise<void> {
  const outcome = n.outcome;
  if (!outcome || n.sending) return;
  const text = n.update ? outcome : `${outcome} Restart reason: ${n.reason}`;
  // The inbox is recalled from any chat: it gets the app's words, never the reason a chat gave.
  const tellInbox = (chatId?: string) => inboxRestartReport({ key: `${n.requestedAt}:${n.target}`, outcome, chatId });
  if (n.channel === "inbox") {
    if (tellInbox()) replaceNotice(n, null);
  } else if (n.channel === "chat") {
    const inChat = await deps.addRow(n.target, text, `restart-report-${n.requestedAt}-${n.target}`);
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
  asked.clear();
  up = null;
}
