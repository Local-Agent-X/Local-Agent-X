// A file someone sent a bot channel (a photo, a voice note, a document),
// saved where uploads live and described to the agent in one wording for
// every channel.

import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { getRuntimeConfig } from "../config.js";

/** Which of a message's text its sender wrote, named by the bridge that composed it.
 *  Kept with the turn's record of who sent it (server/inbound-channel-runner.ts). */
export interface InboundWords {
  /** `all` of the text, or the pieces the sender wrote or said, in order, where the app
   *  wrote the rest: a file's caption, words sent beside one. A bridge always says.
   *  Absent, it is not known: the message was kept by a version that did not. */
  typedParts?: string[] | "all";
  /** Said in a voice note: the text is its transcript. */
  heard?: true;
}

/** What a bridge says of a message it has just composed. */
export type StatedWords = InboundWords & Required<Pick<InboundWords, "typedParts">>;

/** The sender's own words in a described file: its caption, when the description quotes it. */
export function captionWords(described: string, caption: unknown): StatedWords {
  return { typedParts: typeof caption === "string" && caption.trim() && described.includes(caption) ? [caption] : [] };
}

/** Save the bytes under ~/.lax/uploads and return the absolute path. */
export function saveInboundUpload(bytes: Buffer, prefix: string, kind: string, ext: string): string {
  const uploadsDir = join(getLaxDir(), "uploads");
  mkdirSync(uploadsDir, { recursive: true });
  const safeExt = (ext.replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin").slice(0, 8);
  const fullPath = join(uploadsDir, `${prefix}-${kind}-${Date.now()}.${safeExt}`);
  writeFileSync(fullPath, bytes);
  return fullPath;
}

/** The message the agent reads in place of a file it cannot see inline. */
export function describeInboundFile(channel: string, kind: string, localPath: string, extra: string, caption?: string): string {
  // The served /uploads URL is what media tools take (generate_video /
  // generate_image cannot fetch a local path, and it trips the attachment
  // egress gate); the local path is for tools that read the file directly.
  const url = `http://127.0.0.1:${getRuntimeConfig().port}/uploads/${basename(localPath)}`;
  const said = caption ? ` Caption: "${caption}".` : "";
  return `[User sent a ${kind} message via ${channel}. Reference URL: ${url} — pass THIS to media tools (generate_video / generate_image / view_image); a local path won't work for those. Local copy: ${localPath} (for transcription / OCR that read the file directly). Metadata: ${extra}.${said} To hear what was said in a voice note, audio or video, call transcribe_media on the local copy; to SEE a video, call read_video_frames on it; to read text out of an image, call ocr.]`;
}

/** The message the agent reads when a file could not be fetched. */
export function describeFailedFile(channel: string, kind: string, error: string): string {
  return `[User sent a ${kind} message via ${channel} but download failed: ${error}. Tell the user you couldn't process it.]`;
}
