// A chat's live approval card, copied into the inbox when the person it asks
// is not where the card is, so the phone alert (src/phone-push/, which hears
// every new inbox item) reaches them. Two things decide that, and a card is
// copied once whichever speaks first:
//   - the desktop app: they walked away from the computer (no keyboard or mouse
//     input on the whole machine for a while, desktop/src/approval-presence.ts).
//     It tells the server which card; the server copies the card from its own
//     record, never from the message.
//   - phone-card-alert.ts, for work that came from the paired phone: no phone
//     shows the card's chat.
//
// The copy answers the card itself: Approve or Decline on the phone (or the
// bell) resolves the card exactly as a click in the chat would, and the copy
// closes when the card settles any other way (a click at the desk, the
// deadline, a chat reply), so the phone never offers a stale question.
//
// Unlike a parked call (approvals.ts) nothing runs from the inbox: the card's
// own turn is still waiting on the answer, and it runs the call.

import { getApprovalManager, onApprovalAsked, onApprovalSettled } from "../approval-manager.js";
import { chatOfSession } from "../agency/running-workers.js";
import { onPhoneViewChange, phoneViewOf } from "../broker-transport/phone-view.js";
import { registerDesktopApprovalAwayHandler } from "../desktop-bridge.js";
import { workCameFromPhone } from "../ops/delegation.js";
import { redactString } from "../ops/redactor.js";
import type { ActionPreview } from "../types.js";
import { inboxStore, postToInbox, resolveInboxWhere } from "./index.js";
import { APPROVAL_ACTIONS, describeDeferredArgs, type InboxActResult } from "./approvals.js";
import { createPhoneCardAlerts } from "./phone-card-alert.js";
import { isPinned, MAX_INBOX_BODY } from "./store.js";
import type { InboxItem } from "./types.js";

export interface LiveCard {
  approvalId: string;
  sessionId: string;
  toolName: string;
  /** The card's sentence, as the chat shows it. */
  context: string;
  /** What the card shows will run, when it carries a typed preview. */
  preview?: ActionPreview;
  /** The call's arguments, without the dispatcher's `_` keys. */
  args: Record<string, unknown>;
}

const CLOSING = "Approve or Decline answers the card in the chat; the agent is waiting on it.";
/** What the context and the action share: the body, less the closing sentence
 *  and the blank line after each part. */
const PARTS_CHARS = MAX_INBOX_BODY - CLOSING.length - 4;
/** Kept for the action however long the context is. */
const ACTION_CHARS = 2_400;
/** A folder, and the review's findings, leave the rest of the action to the command. */
const FOLDER_CHARS = 300;
const REVIEW_CHARS = 1_200;
const MARKER_CHARS = 60;

/** Text as the owner reads it elsewhere: line breaks kept, secrets masked.
 *  Always before a cut, since half a secret no longer matches its pattern. */
function masked(text: string): string {
  return redactString(text.replace(/\r\n/g, "\n").trim()).redacted;
}

/** Text over `max` keeps its start and its end and says how much is missing
 *  between them: what a plain cut hides at the end may be the dangerous part. */
function keepEnds(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = max - MARKER_CHARS;
  const head = Math.ceil(kept / 2);
  const tail = kept - head;
  return `${text.slice(0, head)}\n[… ${text.length - kept} characters not shown …]\n${text.slice(text.length - tail)}`;
}

type ReviewPreview = Extract<ActionPreview, { kind: "publish-review" }>;

/** The review as its card shows it (public/js/chat-render-publish-review.js). */
function reviewText(review: ReviewPreview, max: number): string {
  const head = `Pre-publish review: ${review.status}`;
  const details = keepEnds(masked([
    review.summary,
    ...(review.reason ? [review.reason] : []),
    ...review.findings.map((f) => `- [${f.severity}] ${f.location}: ${f.problem} ${f.why} Fix: ${f.fix}`),
    ...(review.unknown ?? []).map((u) => `Not reviewed: ${u.label} — ${u.reason}`),
  ].join("\n")), REVIEW_CHARS);
  return [head, keepEnds(masked(review.command), max - head.length - details.length - 2), details].join("\n");
}

/** What a yes would run, in at most `max` characters: the command and its
 *  folder, the publish and its review, else the call's arguments. */
function actionText(card: LiveCard, max: number): string {
  const { preview } = card;
  if (preview?.kind === "shell") {
    const folder = preview.cwd ? `\nRuns in ${keepEnds(masked(preview.cwd), FOLDER_CHARS)}` : "";
    return keepEnds(masked(preview.cmd), max - folder.length) + folder;
  }
  if (preview?.kind === "publish-review") return reviewText(preview, max);
  return keepEnds(describeDeferredArgs(card.args).join("\n").trim(), max);
}

/** Why the card asks, what a yes would run, and what answering does. The inbox
 *  is stored, recalled by memory and sent to the phone, so both are masked. */
function liveApprovalBody(card: LiveCard): string {
  const reserved = Math.min(actionText(card, Infinity).length, ACTION_CHARS);
  const context = keepEnds(masked(card.context), PARTS_CHARS - reserved);
  const action = actionText(card, PARTS_CHARS - context.length);
  return [context, action, CLOSING].filter(Boolean).join("\n\n");
}

/** Copy a live card into the inbox. One item per card: a repeat updates it. */
export function inboxLiveApproval(card: LiveCard): InboxItem | null {
  return postToInbox({
    kind: "approval",
    title: `Waiting for your approval: ${card.toolName}`,
    body: liveApprovalBody(card),
    needsYou: true,
    key: `live-approval:${card.approvalId}`,
    link: { sessionId: card.sessionId },
    actions: APPROVAL_ACTIONS,
    liveApprovalId: card.approvalId,
  });
}

/** The live card a stored inbox item answers, if it is one. */
export function liveApprovalOf(itemId: string): string | undefined {
  return inboxStore().get(itemId)?.liveApprovalId;
}

/** The approval manager, as an answer from the inbox needs it. */
export interface LiveCards {
  /** Would a yes to `shown` count for this card (approval-manager.ts)? */
  yesCounts(approvalId: string, shown: string): boolean;
  /** Settle the card; false when it had already settled. */
  resolve(approvalId: string, approved: boolean, shown: string): boolean;
}

/**
 * Answer the card from its inbox copy: claim the item (one answer wins, as for
 * a parked call), then resolve the card, with the text the user answered. A
 * yes this copy's words can't carry is refused before the claim: the copy
 * stays open and its card waits. A card that had already settled is said to
 * have, since nothing ran on this answer.
 */
export function answerLiveApproval(
  itemId: string,
  approved: boolean,
  cards: LiveCards,
  onAnswered?: () => void,
): InboxActResult {
  const item = inboxStore().get(itemId);
  if (approved && item && isPinned(item) && item.liveApprovalId && !cards.yesCounts(item.liveApprovalId, item.body)) {
    return { ok: false, refused: "not-shown" };
  }
  const claim = inboxStore().claimApproval(itemId, approved ? "approved" : "declined");
  if (claim.kind !== "claimed") return { ok: false, refused: claim.kind };
  const approvalId = claim.item.liveApprovalId;
  if (!approvalId) return { ok: false, refused: "not-approval" };
  onAnswered?.();
  if (!cards.resolve(approvalId, approved, claim.item.body)) {
    return { ok: true, resolution: "failed", error: "That card was already answered or had expired in the chat, so this answer changed nothing." };
  }
  return { ok: true, resolution: approved ? "approved" : "declined" };
}

/** The card settled some other way: close its copy so the phone stops asking. */
export function settleLiveApproval(approvalId: string): number {
  return resolveInboxWhere((item) => item.liveApprovalId === approvalId);
}

let started = false;

/** Cards copied and still waiting: a second reason to ring is not a second ring. */
const copied = new Set<string>();

function copyCard(approvalId: string): void {
  const card = copied.has(approvalId) ? undefined : getApprovalManager().pendingCard(approvalId);
  if (card && inboxLiveApproval({ approvalId, ...card })) copied.add(approvalId);
}

/** The chat a card waits in, when the work that asks came from the paired phone. */
function phoneChatOf(approvalId: string): string | undefined {
  const work = getApprovalManager().pendingCardWork(approvalId);
  return work && workCameFromPhone(work.sessionId, work.opId) ? chatOfSession(work.sessionId) : undefined;
}

/** Copy a card the desktop says its user walked away from (main's
 *  `lax:approval-away`) or one the phone that asked for it does not show, and
 *  close copies as their cards settle. Called once at boot, beside the phone
 *  alerts (src/server/lifecycle.ts). */
export function startLiveApprovalCopies(): void {
  if (started) return;
  started = true;
  const phone = createPhoneCardAlerts({ phoneChatOf, viewOf: phoneViewOf, ring: copyCard });
  registerDesktopApprovalAwayHandler(copyCard);
  onApprovalAsked(phone.asked);
  onPhoneViewChange(phone.viewChanged);
  onApprovalSettled((approvalId) => {
    phone.settled(approvalId);
    copied.delete(approvalId);
    settleLiveApproval(approvalId);
  });
}
