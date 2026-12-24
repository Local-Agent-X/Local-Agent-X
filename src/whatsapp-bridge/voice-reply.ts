// WhatsApp's side of a voice-or-text reply (bridge-voice/reply.ts decides and
// falls back): how its text goes out in chunks, and one piece of per-process
// state.
//
//   markVoiceMirror(phone): one-shot — when the inbound was a voice note,
//     the reply for THAT turn goes back as voice regardless of the /voice
//     toggle. Cleared in the caller's finally.

import { sendVoiceOrTextReply } from "../bridge-voice/reply.js";
import { sendTextInParts } from "../messaging-bridge/dm-turn.js";
import type { BridgeReply } from "./types.js";

const _voiceMirrorForPhone = new Set<string>();

/** Mark a phone for voice-mirror reply on the next turn. */
export function markVoiceMirror(phone: string): void {
  _voiceMirrorForPhone.add(phone);
}

/** Clear the one-shot voice-mirror flag — call from a finally block. */
export function clearVoiceMirror(phone: string): void {
  _voiceMirrorForPhone.delete(phone);
}

export interface VoiceReplyDeps {
  sendToJid: (jid: string, text: string) => Promise<boolean>;
  sendVoiceToJid: (jid: string, ogg: Buffer) => Promise<boolean>;
}

export async function dispatchReplyToJid(
  deps: VoiceReplyDeps,
  jid: string,
  phone: string,
  reply: BridgeReply,
): Promise<boolean> {
  return sendVoiceOrTextReply({
    platform: "whatsapp", chatId: phone, mirrorVoice: _voiceMirrorForPhone.has(phone),
    textForWire: reply.text, speakable: reply.speakable ?? reply.text, progress: reply,
    sendText: (text, prefix) => sendTextInParts(text, 4000, (chunk) => deps.sendToJid(jid, chunk), reply, prefix),
    sendVoice: (ogg) => deps.sendVoiceToJid(jid, ogg),
  });
}
