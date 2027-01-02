// Which chat the paired phone shows right now, as far as the desktop knows, for
// whoever has to decide between "they can see it" and "ring them"
// (inbox/phone-card-alert.ts).
//
// The facts, both from the phone's own chat data channel (chat-bridge.ts):
//   - is the channel up? It is the phone's own link, whose ICE consent checks end
//     a dead one (a phone the system froze) within about 30 s. The loopback
//     /ws/chat socket behind it is no such fact: the desktop holds both its ends,
//     so it stays open and answers its own heartbeat whatever the phone does.
//   - which chat did it last name? The phone subscribes each time it opens a chat
//     and on every new link, and draws only that chat's frames.
// Not known: the phone sends nothing when it goes from a chat to another screen,
// or to the background with its link still up. Until the link drops it reads as
// still showing that chat.

/** `showing`: this chat is the one it opened last. `elsewhere`: it opened another.
 *  `connecting`: its link is up and it has not named a chat on it yet.
 *  `away`: no phone is connected. */
export type PhoneView = "showing" | "elsewhere" | "connecting" | "away";

/** A phone's open chat channel → the chat it last named on it. */
const links = new Map<object, string | null>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of [...listeners]) listener();
}

/** A phone's chat channel opened. */
export function phoneLinkOpened(link: object): void {
  links.set(link, null);
  changed();
}

/** That channel closed, or its bridge did. */
export function phoneLinkClosed(link: object): void {
  if (links.delete(link)) changed();
}

/** A frame the phone sent on an open channel: opening a chat and writing in one
 *  both say which chat it shows. */
export function notePhoneFrame(link: object, text: string): void {
  if (!links.has(link)) return;
  let frame: { type?: unknown; sessionId?: unknown } | null;
  try { frame = JSON.parse(text) as typeof frame; } catch { return; }
  if (typeof frame?.sessionId !== "string" || !frame.sessionId) return;
  const shown = links.get(link);
  let next = shown;
  if (frame.type === "subscribe" || frame.type === "chat" || frame.type === "inject") next = frame.sessionId;
  else if (frame.type === "unsubscribe" && shown === frame.sessionId) next = null;
  if (next === shown) return;
  links.set(link, next ?? null);
  changed();
}

/** Where the phone is, for chat `sessionId`. With several, the nearest counts. */
export function phoneViewOf(sessionId: string): PhoneView {
  const shown = [...links.values()];
  if (shown.length === 0) return "away";
  if (shown.includes(sessionId)) return "showing";
  return shown.includes(null) ? "connecting" : "elsewhere";
}

/** Hear that a phone connected, left or opened another chat. */
export function onPhoneViewChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
