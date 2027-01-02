// When a live approval card of work that came from the paired phone goes to the
// inbox, and so rings that phone: as soon as no phone shows its chat, whatever
// happens at the desk. The desktop's own rule (live-approval.ts, "walked away")
// waits for the computer to go quiet, which says nothing about a person who wrote
// from the phone and left the app: their card denied itself unheard (2027-01-02).
//
//   no phone connected, or it is open on another chat (where the phone draws
//     nothing of this one): at once
//   the phone shows the chat: nothing, until it stops. Then LEFT_GRACE_MS, so a
//     link that drops and comes back does not ring
//   the phone is connected and has not named a chat yet: the same grace
//
// Work that came from the desk keeps the desktop's rule alone. What "shows" means
// is broker-transport/phone-view.ts; who the work came from, ops/delegation.ts
// workCameFromPhone.
import type { PhoneView } from "../broker-transport/phone-view.js";

/** How long the chat may be out of sight before its card rings: longer than a
 *  reconnect takes, short beside the card's five minutes. */
export const LEFT_GRACE_MS = 10_000;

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

export function createPhoneCardAlerts(deps: PhoneCardDeps): PhoneCardAlerts {
  /** Cards waiting to see whether the phone leaves: their chat, and the grace once it has. */
  const waiting = new Map<string, { chatId: string; grace?: ReturnType<typeof setTimeout> }>();

  const drop = (approvalId: string): void => {
    clearTimeout(waiting.get(approvalId)?.grace);
    waiting.delete(approvalId);
  };
  const look = (approvalId: string): void => {
    const card = waiting.get(approvalId);
    if (!card) return;
    if (deps.viewOf(card.chatId) === "showing") {
      clearTimeout(card.grace);
      card.grace = undefined;
    } else if (!card.grace) {
      card.grace = setTimeout(() => { drop(approvalId); deps.ring(approvalId); }, LEFT_GRACE_MS);
      card.grace.unref?.();
    }
  };

  return {
    asked(approvalId) {
      const chatId = deps.phoneChatOf(approvalId);
      if (chatId === undefined) return;
      const view = deps.viewOf(chatId);
      if (view === "away" || view === "elsewhere") { deps.ring(approvalId); return; }
      waiting.set(approvalId, { chatId });
      look(approvalId);
    },
    settled: drop,
    viewChanged() { for (const approvalId of [...waiting.keys()]) look(approvalId); },
  };
}
