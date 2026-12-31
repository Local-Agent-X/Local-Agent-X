/**
 * Timed-media perception — transcribe_media (what is SAID) and
 * read_video_frames (what is SHOWN). The two halves of "watch this video".
 *
 * Both are thin ToolDefinitions: they resolve the model-supplied path, bind it
 * to the validated canonical inode, and hand that path to an engine module
 * (transcribe-media.ts / video-frames.ts) that never sees an unvalidated path
 * — the same split ocr-tool.ts uses.
 */

import { existsSync, closeSync } from "node:fs";
import type { ToolDefinition } from "../types.js";
import { openValidatedRead } from "../security/layer/index.js";
import { wrapExternalContent } from "../sanitize.js";
import { sessionIdOf } from "../workspace/paths.js";
import { unattendedCall } from "../tool-execution/internal-args.js";
import { isUserChat } from "../chat-ws/app-message.js";
import { pathAsChecked } from "./shared/checked-bytes.js";
import { resolveMediaPath } from "./shared/media-path.js";
import { TRANSCRIBABLE_EXTS, VIDEO_EXTS } from "./shared/media-formats.js";

/** Bind a model-supplied media path to the validated canonical inode, so the
 *  bytes ffmpeg opens are the bytes the file-access gate approved and a
 *  symlink swapped in afterwards (R4-19) is rejected here. `opens`: the file
 *  ffmpeg is given, a copy where the call was judged by its content. */
async function openMediaPath(args: Record<string, unknown>, allowed: ReadonlySet<string>, kind: string):
  Promise<{ canonicalPath: string; opens: string } | { error: string }> {
  let filePath: string;
  try {
    filePath = resolveMediaPath(String(args.path || ""), sessionIdOf(args));
  } catch (e) {
    return { error: (e as Error).message };
  }
  if (!existsSync(filePath)) return { error: `File not found: ${filePath}` };
  const ext = filePath.split(".").pop()?.toLowerCase() || "";
  if (!allowed.has(ext)) {
    return { error: `Not a ${kind} file: .${ext}. Supported: ${[...allowed].sort().join(", ")}.` };
  }
  try {
    const { fd, canonicalPath } = openValidatedRead(filePath);
    closeSync(fd);
    return { canonicalPath, opens: await pathAsChecked(args, canonicalPath) };
  } catch (e) {
    return { error: `Cannot read ${filePath}: ${(e as Error).message}` };
  }
}

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

export const transcribeMediaTool: ToolDefinition = {
  name: "transcribe_media",
  description:
    "Transcribe the speech in a local audio OR video file into timestamped text. " +
    "Use this whenever the user asks what was said in a recording, meeting, voice note, podcast, or video — " +
    "including a video, where this reads the audio track (pair it with read_video_frames to also SEE the video). " +
    "Supports mp3, m4a, wav, ogg, opus, flac, aac, and every video container. " +
    "Runs on this computer in the background. In a chat, a long recording comes back as started: the app wakes the chat with the transcript when it is done, so end your turn rather than waiting. Elsewhere it may come back partly done and still running: call again with start_at=end_at to continue the same job (it never restarts). " +
    "Long recordings return at most 30 minutes per call; the result names its end_at — call again with start_at=end_at to continue.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the audio or video file (absolute, relative, or a bare filename from ~/.lax/uploads)" },
      start_at: { type: "number", description: "Second to start transcribing from (default 0). Pass the end_at a previous call printed to continue a long recording." },
    },
    required: ["path"],
  },
  async execute(args) {
    const opened = await openMediaPath(args, TRANSCRIBABLE_EXTS, "audio or video");
    if ("error" in opened) return { content: opened.error, isError: true };

    try {
      const { transcribeMediaFile, formatTranscript } = await import("./transcribe-media.js");
      const sessionId = sessionIdOf(args);
      const result = await transcribeMediaFile(opened.opens, {
        startSec: args.start_at != null ? Number(args.start_at) : 0,
        // A person's chat is woken when a long job ends; a run nobody watches
        // keeps calling until it has the whole file.
        notifySession: sessionId && !unattendedCall(args) && isUserChat(sessionId) ? sessionId : undefined,
      });
      const endAt = Math.floor(result.endSec);
      const span = {
        start_at: result.startSec, end_at: endAt, has_more: result.hasMore,
        ...(result.stillRunning ? { still_running: true } : {}),
        ...(result.downloadingModelPct !== undefined ? { downloading_model_pct: result.downloadingModelPct } : {}),
      };
      // The first recording anyone transcribes waits on the one-time model download.
      const fetching = result.downloadingModelPct !== undefined
        ? `first downloading the speech model (about 1 GB, once; ${result.downloadingModelPct}% so far)`
        : "";
      if (result.willNotify) {
        return {
          content: `Transcribing ${opened.canonicalPath} in the background on this computer (${fetching || `${clock(endAt)} of ${clock(result.durationSec)} done so far`}). ` +
            `The app wakes this chat with the transcript when it is finished. Tell the user it is under way and end your turn: ` +
            `do not call transcribe_media again, wait, or start another job for it.`,
          metadata: { ...span, will_notify: true },
        };
      }
      // A local job keeps transcribing after this call returns: the next call
      // continues it, so the agent waits on it rather than starting over.
      const running = result.stillRunning
        ? `\n\nStill transcribing in the background on this computer (${fetching || `${clock(endAt)} of ${clock(result.durationSec)} done`}). ` +
          `Call transcribe_media again with start_at=${endAt} for the rest: it continues the same job, it does not restart. Tell the user it is still going rather than giving up.`
        : "";

      if (result.windows.length === 0) {
        if (result.stillRunning) return { content: `Transcribing ${opened.canonicalPath}: nothing from ${result.startSec}s is finished yet.${running}`, metadata: span };
        return { content: `No speech detected in ${opened.canonicalPath} between ${result.startSec}s and ${endAt}s (end_at=${endAt}).`, metadata: span };
      }

      const header = result.durationSec > 0
        ? `Transcript of ${opened.canonicalPath} (${result.durationSec.toFixed(0)}s total), covering ${result.startSec}s-${endAt}s (start_at=${result.startSec}, end_at=${endAt})`
        : `Transcript of ${opened.canonicalPath}, covering ${result.startSec}s-${endAt}s (start_at=${result.startSec}, end_at=${endAt})`;
      const more = running || (result.hasMore
        ? `\n\nThis file continues past ${endAt}s — call transcribe_media again with start_at=${endAt} for the rest.`
        : "");

      // A transcript is text the FILE supplied, not the user — wrap it so a
      // recording that reads out instructions is quoted, not obeyed.
      return {
        content: `${header}:\n\n${wrapExternalContent(formatTranscript(result), "transcribe_media", { file: opened.canonicalPath })}${more}`,
        metadata: span,
      };
    } catch (e) {
      return { content: `Transcription failed: ${(e as Error).message}`, isError: true };
    }
  },
};

export const readVideoFramesTool: ToolDefinition = {
  name: "read_video_frames",
  description:
    "SEE a local video by sampling still frames from it, evenly spaced across its length, and viewing them. " +
    "Use this when the user asks you to watch, look at, review, or describe what happens in a video file. " +
    "This gives you the PICTURE only — call transcribe_media on the same file for what is said. " +
    "Supports mp4, mov, webm, mkv, avi, m4v.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the video file (absolute, relative, or a bare filename from ~/.lax/uploads)" },
      frames: { type: "number", description: "How many frames to sample, 1-12 (default 6). Use more for a long or fast-moving video." },
      question: { type: "string", description: "What to look for in the video (default: describe what happens)" },
    },
    required: ["path"],
  },
  async execute(args) {
    const opened = await openMediaPath(args, VIDEO_EXTS, "video");
    if ("error" in opened) return { content: opened.error, isError: true };

    try {
      const { sampleVideoFrames, DEFAULT_FRAMES } = await import("./video-frames.js");
      const sample = await sampleVideoFrames(
        opened.opens,
        args.frames != null ? Number(args.frames) : DEFAULT_FRAMES,
      );
      const question = String(args.question || "Describe what happens in this video.");
      const lengthNote = sample.durationSec > 0 ? ` (${sample.durationSec.toFixed(1)}s)` : "";
      const stamps = sample.frames.map(f => `${f.atSec.toFixed(1)}s`).join(", ");

      return {
        content:
          `${sample.frames.length} frame(s) sampled from ${opened.canonicalPath}${lengthNote} at ${stamps}, ` +
          `shown to you below in order.\nQuestion: ${question}`,
        _images: sample.frames.map(f => ({
          mime: "image/jpeg",
          b64: f.jpeg.toString("base64"),
          path: `${opened.canonicalPath}@${f.atSec.toFixed(1)}s`,
          question,
        })),
      };
    } catch (e) {
      return { content: `Reading video frames failed: ${(e as Error).message}`, isError: true };
    }
  },
};
