// Which chat the paired phone shows right now, as far as the desktop knows, for
// whoever has to decide between "they can see it" and "ring them"
// (inbox/phone-card-alert.ts).
//
// The facts, both from the phone's own chat data channel (chat-bridge.ts):
//   - is the channel up? It is the phone's own link, whose ICE consent checks end
//     a dead one (a phone the system froze) within about 30 s. The loopback
//     /ws/chat socket behind it is no such fact: the desktop holds both its ends,
//     so it stays open and answers its own heartbeat whatever the phone does.
//   - which chat is on its screen? It says so itself (`chat_on_screen`), on each
//     change and on each new link: a chat's id, or null for none (Home, an app, a
//     sheet over the chat, the lock screen, the background). A chat off the screen
//     stays subscribed, for the reply being written and a call.
//   - a phone on an older version never says that. It subscribes each time it opens
//     a chat, and on every new link once that chat's history has loaded, so the chat
//     it last named is the one it shows, until its link drops.

/** `showing`: this chat is on its screen. `elsewhere`: another is, or none.
 *  `connecting`: its link is up and it has said nothing yet. `away`: no phone is
 *  connected. */
export type PhoneView = "showing" | "elsewhere" | "connecting" | "away";

interface PhoneLink {
  /** The chat it shows: null for none, undefined while it has not said. */
  chat?: string | null;
  /** It says what is on its screen, so the other frames it sends don't decide it. */
  tells?: true;
}

/** Each phone's open chat channel. */
const links = new Map<object, PhoneLink>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of [...listeners]) listener();
}

/** A phone's chat channel opened. */
export function phoneLinkOpened(link: object): void {
  links.set(link, {});
  changed();
}

/** That channel closed, or its bridge did. */
export function phoneLinkClosed(link: object): void {
  if (links.delete(link)) changed();
}

/** A frame the phone sent on an open channel. True when it was for this module
 *  alone, so there is nothing in it for the chat server. */
export function notePhoneFrame(link: object, text: string): boolean {
  const phone = links.get(link);
  let frame: { type?: unknown; sessionId?: unknown; chatId?: unknown } | null;
  try { frame = JSON.parse(text) as typeof frame; } catch { return false; }
  if (frame?.type === "chat_on_screen") {
    const { chatId } = frame;
    if (phone && (chatId === null || (typeof chatId === "string" && chatId))) {
      phone.tells = true;
      show(phone, chatId);
    }
    return true;
  }
  if (!phone || phone.tells || typeof frame?.sessionId !== "string" || !frame.sessionId) return false;
  if (frame.type === "subscribe" || frame.type === "chat" || frame.type === "inject") show(phone, frame.sessionId);
  else if (frame.type === "unsubscribe" && phone.chat === frame.sessionId) show(phone, null);
  return false;
}

function show(phone: PhoneLink, chat: string | null): void {
  if (phone.chat === chat) return;
  phone.chat = chat;
  changed();
}

/** Where the phone is, for chat `sessionId`. With several, the nearest counts. */
export function phoneViewOf(sessionId: string): PhoneView {
  const shown = [...links.values()].map((phone) => phone.chat);
  if (shown.length === 0) return "away";
  if (shown.includes(sessionId)) return "showing";
  return shown.includes(undefined) ? "connecting" : "elsewhere";
}

/** Hear that a phone connected, left or opened another chat. */
export function onPhoneViewChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
