// When a live approval card of work that came from the paired phone goes to the
// inbox, and so rings that phone: as soon as no phone shows its chat, whatever
// happens at the desk. The desktop's own rule (live-approval.ts, "walked away")
// waits for the computer to go quiet, which says nothing about a person who wrote
// from the phone and left the app: their card denied itself unheard (2027-01-02).
//
//   the phone shows the chat: nothing, until it stops
//   it shows another chat or none, or no phone is connected: after LEFT_GRACE_MS.
//     It may be in a photo picker or between two links, or this server may have
//     just started
//   the phone is connected and has not said which chat it shows: it is loading one,
//     or sits on a screen with none. It is waited for while that is so, and rings
//     UNSEEN_LIMIT_MS after the chat was last in sight (or the card went up) if it
//     never says. That limit holds through any number of links that come and go.
//
// Work that came from the desk keeps the desktop's rule alone. What "shows" means
// is broker-transport/phone-view.ts; who the work came from, ops/delegation.ts
// workCameFromPhone.
import type { PhoneView } from "../broker-transport/phone-view.js";

/** How long the chat may be out of sight before its card rings: longer than a
 *  reconnect takes, short beside the card's five minutes. */
export const LEFT_GRACE_MS = 10_000;

/** The longest a card stays unseen and silent, whatever the phone's link does. */
export const UNSEEN_LIMIT_MS = 30_000;

export interface PhoneCardDeps {
  /** The chat a card waits in, when its work came from the phone; else undefined. */
  phoneChatOf(approvalId: string): string | undefined;
  viewOf(chatId: string): PhoneView;
  /** Copy the card to the inbox, which rings. */
  ring(approvalId: string): void;
}

export interface PhoneCardAlerts {
  asked(approvalId: string): void;
  settled(approvalId: string): void;
  viewChanged(): void;
}

interface WaitingCard {
  chatId: string;
  view?: PhoneView;
  /** Runs while the phone is known not to show the chat. */
  grace?: ReturnType<typeof setTimeout>;
  /** Runs from when the chat went out of sight until it is shown. */
  limit?: ReturnType<typeof setTimeout>;
}

export function createPhoneCardAlerts(deps: PhoneCardDeps): PhoneCardAlerts {
  /** Cards not rung yet. */
  const waiting = new Map<string, WaitingCard>();

  const drop = (approvalId: string): void => {
    const card = waiting.get(approvalId);
    clearTimeout(card?.grace);
    clearTimeout(card?.limit);
    waiting.delete(approvalId);
  };
  const ringIn = (approvalId: string, ms: number): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => { drop(approvalId); deps.ring(approvalId); }, ms);
    timer.unref?.();
    return timer;
  };
  const look = (approvalId: string, card: WaitingCard): void => {
    const view = deps.viewOf(card.chatId);
    if (view === card.view) return;
    card.view = view;
    if (view === "showing" || view === "connecting") { clearTimeout(card.grace); card.grace = undefined; }
    if (view === "showing") { clearTimeout(card.limit); card.limit = undefined; return; }
    card.limit ??= ringIn(approvalId, UNSEEN_LIMIT_MS);
    if (view !== "connecting") card.grace ??= ringIn(approvalId, LEFT_GRACE_MS);
  };

  return {
    asked(approvalId) {
      const chatId = deps.phoneChatOf(approvalId);
      if (chatId === undefined) return;
      const card: WaitingCard = { chatId };
      waiting.set(approvalId, card);
      look(approvalId, card);
    },
    settled: drop,
    viewChanged() { for (const [approvalId, card] of [...waiting]) look(approvalId, card); },
  };
}
