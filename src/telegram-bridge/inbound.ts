import { transcribeOggBuffer } from "../bridge-voice/index.js";
import { sendVoiceOrTextReply, type ReplyDeliveryProgress } from "../bridge-voice/reply.js";
import { describeFailedFile, describeInboundFile } from "../messaging-bridge/inbound-file.js";
import { apiCall, downloadTelegramFile, sendMessage, sendVoice } from "./api.js";
import { _voiceMirrorForChat, telegramLogger } from "./types.js";

/**
 * Detect voice/audio/photo/video/document messages, download the file, and
 * return a text description the agent can reason about. Returns empty string
 * if the message has nothing we know how to forward.
 */
export async function describeNonTextMessage(msg: any, token: string): Promise<string> {
  let fileId = ""; let kind = ""; let extra = "";
  if (msg.voice) { fileId = msg.voice.file_id; kind = "voice"; extra = `${msg.voice.duration || "?"}s, ${msg.voice.mime_type || "audio/ogg"}`; }
  else if (msg.audio) { fileId = msg.audio.file_id; kind = "audio"; extra = `${msg.audio.duration || "?"}s, ${msg.audio.mime_type || "audio/mpeg"}, title=${msg.audio.title || "?"}`; }
  else if (msg.video) { fileId = msg.video.file_id; kind = "video"; extra = `${msg.video.duration || "?"}s, ${msg.video.mime_type || "video/mp4"}, ${msg.video.width}x${msg.video.height}`; }
  else if (msg.video_note) { fileId = msg.video_note.file_id; kind = "video_note"; extra = `${msg.video_note.duration || "?"}s`; }
  else if (msg.photo && Array.isArray(msg.photo) && msg.photo.length > 0) { const largest = msg.photo[msg.photo.length - 1]; fileId = largest.file_id; kind = "photo"; extra = `${largest.width}x${largest.height}`; }
  else if (msg.document) { fileId = msg.document.file_id; kind = "document"; extra = `${msg.document.mime_type || "unknown"}, ${msg.document.file_name || "unnamed"}`; }
  else if (msg.sticker) { fileId = msg.sticker.file_id; kind = "sticker"; extra = msg.sticker.emoji || ""; }

  if (!fileId) return "";
  try {
    const localPath = await downloadTelegramFile(token, fileId, kind);
    return describeInboundFile("Telegram", kind, localPath, extra, typeof msg.caption === "string" ? msg.caption : undefined);
  } catch (e) {
    telegramLogger.error(`[telegram] Failed to download ${kind}:`, (e as Error).message);
    return describeFailedFile("Telegram", kind, (e as Error).message);
  }
}

/**
 * Inbound voice transcription: download the OGG, run STT, return the
 * transcript (or empty string on any failure). Marks the chat as
 * voice-mirrored so the reply mirrors the channel for this turn.
 */
export async function transcribeInboundVoice(msg: any, token: string, chatId: string): Promise<string> {
  if (!msg.voice || !msg.voice.file_id) return "";
  try {
    const info = await apiCall(token, "getFile", { file_id: msg.voice.file_id });
    if (info.ok && info.result?.file_path) {
      const fileUrl = `https://api.telegram.org/file/bot${token}/${info.result.file_path}`;
      const res = await fetch(fileUrl);
      if (res.ok) {
        const oggBuf = Buffer.from(await res.arrayBuffer());
        const transcript = await transcribeOggBuffer(oggBuf);
        if (transcript && transcript.trim()) {
          const text = transcript.trim();
          _voiceMirrorForChat.add(chatId);
          telegramLogger.info(`[telegram] transcribed voice (${oggBuf.length}B): "${text.slice(0, 80)}${text.length > 80 ? "..." : ""}"`);
          return text;
        }
      }
    }
  } catch (e) {
    telegramLogger.warn(`[telegram] voice transcribe failed: ${(e as Error).message}`);
  }
  return "";
}

/**
 * Send the agent's reply to a Telegram chat, by voice or by text
 * (bridge-voice/reply.ts decides and falls back). Voice mode is on when the
 * chat has /voice on, or when this turn answers a voice note.
 */
export async function dispatchReply(
  token: string,
  chatId: string,
  textForWire: string,
  speakable: string,
  progress?: ReplyDeliveryProgress,
): Promise<boolean> {
  return sendVoiceOrTextReply({
    platform: "telegram", chatId, mirrorVoice: _voiceMirrorForChat.has(chatId), textForWire, speakable, progress,
    sendText: (text, prefix) => sendMessage(token, chatId, text, {
      prefix, isComplete: progress?.isDeliveryPartComplete, acknowledge: progress?.acknowledgeDeliveryPart,
    }),
    sendVoice: (ogg) => sendVoice(token, chatId, ogg),
  });
}
