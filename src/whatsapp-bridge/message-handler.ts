// messages.upsert handler — the inbound message-processing loop.
//
// Per-message flow:
//   1. Skip status/group/broadcast JIDs and own outbound (unless self-chat)
//   2. If voice note, transcribe via bridge-voice STT
//   3. Sanitize text (strip zero-width / control chars used in injection)
//   4. Self-chat detection (compare remoteJid to owner's lid / phone JIDs)
//   5. Dedup by msg.key.id; skip stale "append" history
//   6. Allow-list gate (owner + explicit allowedNumbers; default-deny)
//   7. Run it as a chat turn, a stop or a steer (messaging-bridge/dm-turn.ts);
//      a reply that did not arrive is retried
//
// Context is the WhatsAppBridge instance — structural typing means we
// read/mutate the same Sets the class holds (processedMessages,
// processingLock). Reassignments of scalar fields (sock, phoneNumber)
// are read fresh on each invocation via ctx.X access.

import { createLogger } from "../logger.js";
import { markVoiceMirror, clearVoiceMirror, dispatchReplyToJid } from "./voice-reply.js";
import { isOwnerSelfChat } from "./text-utils.js";
import type { WhatsAppBridgeConfig } from "./types.js";
import { runDmTurn } from "../messaging-bridge/dm-turn.js";
import { captionWords, describeFailedFile, describeInboundFile, saveInboundUpload, type StatedWords } from "../messaging-bridge/inbound-file.js";
import { buildMessagingSessionId } from "../session/channel-registry.js";

const logger = createLogger("whatsapp-bridge");
const UNSAFE_INBOUND_FORMAT = /[\u00AD\u034F\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2061-\u206F\uFEFF\uFFF9-\uFFFB]/g;

export interface MessageHandlerContext {
  readonly phoneNumber: string | null;
  readonly selfLid: string | null;
  readonly allowedNumbers: Set<string>;
  readonly processedMessages: Set<string>;
  readonly processingLock: Set<string>;
  readonly sock: any;
  readonly onMessage: WhatsAppBridgeConfig["onMessage"];
  sendMessage(to: string, text: string): Promise<boolean>;
  sendToJid(jid: string, text: string): Promise<boolean>;
  sendVoiceToJid(jid: string, ogg: Buffer): Promise<boolean>;
}

/** The file's extension: from a document's own name, else from its mimetype. */
function mediaExt(mimetype?: string, fileName?: string): string {
  const named = fileName?.includes(".") ? fileName.split(".").pop() : "";
  return named || (mimetype ?? "").split("/")[1]?.split(";")[0] || "bin";
}

/**
 * Detect image/video/document/sticker messages, download the bytes via Baileys,
 * and return the shared description of the saved file. Returns "" when the
 * message carries no media we know how to forward.
 */
export async function describeInboundMedia(msg: any): Promise<string> {
  const m = msg?.message || {};
  let node: any; let kind = ""; let extra = "";
  if (m.imageMessage) { node = m.imageMessage; kind = "image"; extra = node.mimetype || "image"; }
  else if (m.videoMessage) { node = m.videoMessage; kind = "video"; extra = `${node.seconds || "?"}s, ${node.mimetype || "video/mp4"}`; }
  else if (m.documentMessage) { node = m.documentMessage; kind = "document"; extra = `${node.mimetype || "unknown"}, ${node.fileName || "unnamed"}`; }
  else if (m.stickerMessage) { node = m.stickerMessage; kind = "sticker"; extra = node.mimetype || "image/webp"; }
  else return "";

  try {
    const { downloadMediaMessage } = await import("@whiskeysockets/baileys");
    const bytes = await downloadMediaMessage(msg as any, "buffer", {}) as Buffer;
    if (!bytes || bytes.length === 0) throw new Error("empty download");
    const localPath = saveInboundUpload(bytes, "wa", kind, mediaExt(node.mimetype, node.fileName));
    return describeInboundFile("WhatsApp", kind, localPath, extra, typeof node.caption === "string" ? node.caption : undefined);
  } catch (e) {
    logger.error(`[whatsapp] Failed to download ${kind}:`, (e as Error).message);
    return describeFailedFile("WhatsApp", kind, (e as Error).message);
  }
}

/** What the message says to the agent: its text, a voice note's transcript, or a
 *  description of its media; and which of it the sender wrote. */
async function readInboundText(msg: any): Promise<{ text: string | null; words: StatedWords }> {
  let words: StatedWords = { typedParts: "all" };
  let text: string | null =
    msg.message?.conversation
    || msg.message?.extendedTextMessage?.text
    || msg.message?.imageMessage?.caption
    || null;

  // Inbound voice note (ptt) → transcribe via the bridge-voice STT
  // helper. On success, mark this turn as voice-mirrored so the
  // reply goes back as a voice note. On failure (no ffmpeg, no
  // whisper, hallucination filter) fall through and the "audio
  // without text" branch logs + skips in the handler.
  const audioMsg = msg.message?.audioMessage;
  if (!text && audioMsg) {
    try {
      const { downloadMediaMessage } = await import("@whiskeysockets/baileys");
      const { transcribeOggBuffer } = await import("../bridge-voice/index.js");
      const oggBuf = await downloadMediaMessage(msg as any, "buffer", {}) as Buffer;
      if (oggBuf && oggBuf.length > 0) {
        const transcript = await transcribeOggBuffer(oggBuf);
        if (transcript && transcript.trim()) {
          text = transcript.trim();
          words = { typedParts: "all", heard: true };
        }
      }
    } catch (e) {
      logger.warn(`[whatsapp] voice transcribe failed: ${(e as Error).message}`);
    }
  }

  // Inbound image/video/document/sticker → download to uploads/ and hand the
  // model a reference URL (mirrors Telegram). Overrides any bare caption so
  // the agent is told an image exists; without this an uncaptioned photo/doc
  // would fall through to the handler's "!sanitizedText → ignore" branch.
  if (!audioMsg) {
    const media = await describeInboundMedia(msg);
    if (media) {
      const { imageMessage, videoMessage, documentMessage } = msg.message;
      text = media;
      words = captionWords(media, (imageMessage ?? videoMessage ?? documentMessage)?.caption);
    }
  }
  return { text, words };
}

/** An inbound message that passed the dedup and allow-list gates. */
interface AdmittedMessage {
  msg: any;
  msgId: string;
  remoteJid: string;
  phone: string;
  name: string;
  sessionId: string;
  preferVoiceReply: boolean;
}

export function createMessagesUpsertHandler(
  ctx: MessageHandlerContext,
  lidLookup: any,
): (upsert: any) => Promise<void> {
  // Track JIDs we're currently replying to — any fromMe message to these
  // JIDs is our agent's reply, not a fresh user message to process.
  const replyingTo = new Set<string>();
  const connectedAtMs = Date.now();
  const scheduleDeliveryRetry = (msg: any) => {
    const attempt = Number(msg._laxDeliveryAttempt ?? 0) + 1;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempt - 1, 6));
    const timer = setTimeout(() => {
      void handleMessagesUpsert({ type: "notify", messages: [{ ...msg, _laxDeliveryAttempt: attempt }] });
    }, delay);
    timer.unref?.();
  };

  // Runs the message through the shared turn (a stop, a steer, or a turn of its
  // own) and retries it later when its reply did not arrive.
  async function answer(inbound: AdmittedMessage, text: string, words: StatedWords): Promise<void> {
    const { msg, msgId, remoteJid, phone, name, sessionId, preferVoiceReply } = inbound;
    const showPresence = async (state: "composing" | "paused") => { await ctx.sock?.sendPresenceUpdate(state, remoteJid); };
    const delivered = await runDmTurn({
      channel: "whatsapp", key: phone, running: ctx.processingLock,
      onMessage: (message) => ctx.onMessage(message),
      message: {
        from: phone, name, text, ...words, sessionId,
        deliveryId: `message:${String(msgId)}`,
        deliveryFingerprint: JSON.stringify(msg.message),
        // The JID the message came from, which matters for an @lid self-chat.
        deliveryTarget: remoteJid, preferVoiceReply,
      },
      send: (wire, speakable, progress) => dispatchReplyToJid(
        { sendToJid: (j, t) => ctx.sendToJid(j, t), sendVoiceToJid: (j, o) => ctx.sendVoiceToJid(j, o) },
        remoteJid, phone, progress ?? { text: wire, speakable },
      ),
      // "composing" presence expires in ~20s, so it is re-sent every 15s.
      typing: { send: () => showPresence("composing"), everyMs: 15_000 },
      started: () => { replyingTo.add(remoteJid); },
      settled: () => {
        showPresence("paused").catch(() => {});
        // Small delay before clearing — gives time for the sent message
        // event to be processed.
        setTimeout(() => replyingTo.delete(remoteJid), 3000);
        clearVoiceMirror(phone);
      },
    });
    if (!delivered) {
      ctx.processedMessages.delete(msgId);
      scheduleDeliveryRetry(msg);
    }
  }

  async function handleMessagesUpsert(upsert: any): Promise<void> {
    const { messages, type } = upsert;

    // Accept both "notify" (new incoming) and "append" (self-chat / catch-up)
    if (type !== "notify" && type !== "append") return;

    for (const msg of messages) {
      const remoteJid = msg.key.remoteJid || "";
      const fromMe = msg.key.fromMe;

      if (remoteJid.endsWith("@broadcast") || remoteJid.endsWith("@status")) continue;
      if (remoteJid.endsWith("@g.us")) continue; // group messages — out of scope

      const audioMsg = msg.message?.audioMessage;
      const { text, words } = await readInboundText(msg);

      if (text && (typeof text !== "string" || text.length > 10000)) continue;

      // Strip zero-width, RTL/LTR overrides, and other invisible control
      // characters that could be used to hide prompt injection payloads.
      const visible = (s: string) => s.replace(UNSAFE_INBOUND_FORMAT, "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
      const sanitizedText = (text && visible(text)) || null;

      const isSelfChat = isOwnerSelfChat(remoteJid, fromMe, ctx.phoneNumber, ctx.selfLid);

      // Resolve sender phone for access control (incoming from others).
      let senderPhone = remoteJid.split("@")[0];
      if (!isSelfChat && remoteJid.endsWith("@lid") && lidLookup) {
        try {
          const resolved = await lidLookup.get?.(remoteJid);
          if (resolved) senderPhone = String(resolved).split("@")[0];
        } catch {}
      }

      logger.info(`[whatsapp] MSG: fromMe=${fromMe} jid=${remoteJid} phone=${senderPhone} selfChat=${isSelfChat} text="${String(text || "").slice(0, 50).replace(/[\x00-\x1f\x7f]/g, "")}"`);

      // fromMe=true + self-chat = user messaging themselves → allow
      // fromMe=true + NOT self-chat = outbound to someone else → skip
      // fromMe=false = message from someone else → allow
      if (fromMe && !isSelfChat) continue;

      // If we're currently replying to this JID, skip (agent's own reply).
      if (fromMe && replyingTo.has(remoteJid)) continue;

      if (!sanitizedText) {
        const msgType = Object.keys(msg.message || {})[0] || "unknown";
        logger.info(`[whatsapp] Ignoring ${msgType} from ${remoteJid}`);
        continue;
      }

      const msgId = msg.key.id;
      if (!msgId || ctx.processedMessages.has(msgId)) continue;
      ctx.processedMessages.add(msgId);

      // For "append" type, skip old messages (only process recent ones).
      if (type === "append") {
        const msgTs = msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : 0;
        if (msgTs < connectedAtMs - 60_000) continue;
      }

      // Use real phone number for self-chat sessions (not the LID).
      const phone = isSelfChat ? (ctx.phoneNumber || senderPhone) : senderPhone;
      const preferVoiceReply = Boolean(audioMsg && text);

      // If the inbound was a transcribed voice note, mark this phone for
      // voice-mirror reply (handled by dispatchReplyToJid). Cleared in
      // finally regardless of outcome.
      if (audioMsg && text) markVoiceMirror(phone);

      // DEFAULT-DENY: only owner + explicitly allowed numbers.
      const isOwner = ctx.phoneNumber && phone === ctx.phoneNumber;
      if (!isOwner && !ctx.allowedNumbers.has(phone)) {
        logger.info(`[whatsapp] BLOCKED message from ${phone} (not owner or in allowed list)`);
        continue;
      }

      const name = msg.pushName || phone;
      const sessionId = buildMessagingSessionId("whatsapp", phone);
      const inbound: AdmittedMessage = { msg, msgId, remoteJid, phone, name, sessionId, preferVoiceReply };

      const safeName = (name || "unknown").replace(/[\x00-\x1f\x7f]/g, "");
      const safeText = sanitizedText.slice(0, 80).replace(/[\x00-\x1f\x7f]/g, "");
      logger.info(`[whatsapp] → ${safeName} (${phone}): ${safeText}${sanitizedText.length > 80 ? "..." : ""}`);

      // Mark as read (skip for self-chat).
      if (!isSelfChat) {
        try { await ctx.sock.readMessages([{ remoteJid, id: msgId, fromMe: false }]); } catch {}
      }

      await answer(inbound, sanitizedText, { ...words, typedParts: words.typedParts === "all" ? "all" : words.typedParts.map(visible) });
    }
  }
  return handleMessagesUpsert;
}
