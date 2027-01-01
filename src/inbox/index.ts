// The user inbox: the one owner of "things the app needs to tell the user".
// Producers call postToInbox (usually through producers.ts); the HTTP routes
// (src/routes/inbox.ts) read and mutate it for the bell. See AGENTS.md here.

import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { EventBus } from "../event-bus.js";
import { createInboxStore, type InboxAmendment, type InboxStore } from "./store.js";
import { shownText } from "../tool-execution/card-words.js";
import { boundAgentLabel } from "../session/agent-binding.js";
import type { InboxCounts, InboxFrame, InboxInput, InboxItem, StoredInboxItem } from "./types.js";

export type { InboxCounts, InboxFrame, InboxInput, InboxItem, InboxKind, InboxLink, InboxAction, InboxResolution, DeferredCallRecord, StoredInboxItem } from "./types.js";
export { INBOX_KINDS } from "./types.js";
export type { InboxStore, ApprovalClaim } from "./store.js";

const logger = createLogger("inbox");

let cached: { path: string; store: InboxStore } | null = null;

/** The process's store at <lax data dir>/inbox.json. Re-resolved when the data
 *  dir changes so tests pointing LAX_DATA_DIR at a temp dir get their own. */
export function inboxStore(): InboxStore {
  const path = join(getLaxDir(), "inbox.json");
  if (!cached || cached.path !== path) cached = { path, store: createInboxStore(path) };
  return cached.store;
}

/** What a client may see: the producer key, the dismiss stamp and the
 *  deferred-call record stay on the server. */
export function toInboxView(item: StoredInboxItem): InboxItem {
  const { key: _key, dismissedAt: _dismissed, deferredCall: _call, editedFrom: _edited, replacedBy: _replaced, runningIn: _running, liveApprovalId: _live, appChatRequest: _appChat, publishFollowUps: _followUps, ...view } = item;
  return view;
}

/**
 * What the app told the user since `since` (epoch ms), newest first, as a
 * client sees it, dismissed items left out: what a chat should know was
 * already said (the situational digest, canonical-loop/turn-loop/
 * situational-awareness.ts). Read-only; never throws.
 */
export function recentInbox(since: number, cap: number): InboxItem[] {
  try {
    const at = (item: InboxItem) => Math.max(item.createdAt, item.updatedAt ?? 0);
    return inboxStore().list().map(toInboxView)
      .filter((item) => at(item) >= since)
      .sort((a, b) => at(b) - at(a))
      .slice(0, cap);
  } catch (e) {
    logger.warn(`[inbox] recent items not read: ${(e as Error).message}`);
    return [];
  }
}

export function listInbox(): { items: InboxItem[] } & InboxCounts {
  const store = inboxStore();
  return { items: store.list().map(toInboxView), ...store.counts() };
}

async function broadcast(frame: InboxFrame): Promise<void> {
  const { broadcastAll } = await import("../chat-ws/broadcast.js");
  broadcastAll(frame);
}

/**
 * Add (or, for a repeated key, update) an item and tell every open tab.
 * Never throws: a producer is some other subsystem's code path (a cron run,
 * the tool gate, an escalation), and failing to record a notice must not
 * fail that work.
 */
export function postToInbox(input: InboxInput): InboxItem | null {
  try {
    const store = inboxStore();
    // An item that belongs to a personal agent's session (the run that parked
    // a call, the chat a job reported to) says which agent it is from.
    const from = input.from ?? boundAgentLabel(input.deferredCall?.sessionId) ?? boundAgentLabel(input.link?.sessionId);
    const { item, created, changed, replaced } = store.post({ ...input, title: shownText(input.title), body: shownText(input.body), ...(from ? { from } : {}) });
    const view = toInboxView(item);
    if (replaced) {
      broadcast({ type: "inbox_changed", action: "dismiss", id: replaced, ...store.counts() })
        .catch((e) => logger.warn(`[inbox] live frame not sent: ${(e as Error).message}`));
    }
    if (changed) {
      broadcast({ type: "inbox_item", item: view, created, ...store.counts() })
        .catch((e) => logger.warn(`[inbox] live frame not sent: ${(e as Error).message}`));
    }
    // A new item is news beyond the open tabs: the phone alerts hear it here.
    if (created) void EventBus.emit("inbox:posted", { item: view, ...(input.ringThroughQuietHours ? { ringThroughQuietHours: true } : {}), ...(input.quiet ? { quiet: true } : {}) });
    return view;
  } catch (e) {
    logger.warn(`[inbox] could not record "${input.title}": ${(e as Error).message}`);
    return null;
  }
}

/** Change an open item a producer posted (store.ts amend), and have every screen
 *  read the list again: no toast and no phone alert, since it is not news. */
export function amendInboxItem(id: string, edit: (item: StoredInboxItem) => InboxAmendment | null): boolean {
  try {
    const store = inboxStore();
    const changed = store.amend(id, (item) => {
      const change = edit(item);
      return change && { ...change, ...(change.title !== undefined ? { title: shownText(change.title) } : {}), ...(change.body !== undefined ? { body: shownText(change.body) } : {}) };
    });
    if (changed) {
      broadcast({ type: "inbox_changed", action: "resolve", ...store.counts() })
        .catch((e) => logger.warn(`[inbox] live frame not sent: ${(e as Error).message}`));
    }
    return changed;
  } catch (e) {
    logger.warn(`[inbox] could not change ${id}: ${(e as Error).message}`);
    return false;
  }
}

/** Resolve open items a producer no longer stands behind (e.g. an update
 *  notice after the update landed). */
export function resolveInboxWhere(match: (item: StoredInboxItem) => boolean): number {
  try {
    const store = inboxStore();
    const count = store.resolveWhere(match);
    if (count > 0) {
      broadcast({ type: "inbox_changed", action: "resolve", ...store.counts() })
        .catch((e) => logger.warn(`[inbox] live frame not sent: ${(e as Error).message}`));
    }
    return count;
  } catch (e) {
    logger.warn(`[inbox] resolve failed: ${(e as Error).message}`);
    return 0;
  }
}
