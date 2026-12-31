/**
 * Outbound media delivery — send_image / send_video, the tools that hand a
 * local file to the user over their messaging bridge.
 *
 * Split from vision-tools.ts along the line that was already there: these two
 * tools DELIVER bytes to the user, while the tools left behind PERCEIVE them
 * for the model.
 */

import { closeSync, existsSync, fstatSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { ToolDefinition, ToolResult } from "../types.js";
import { createLogger } from "../logger.js";
import { mostMbTaken } from "../tool-policy/tool-policies.js";
import { workspacePath } from "../config.js";
import { openValidatedRead, readValidatedFile } from "../security/layer/index.js";
import { leaveBytesAt } from "../util/leave-bytes.js";
import { sessionIdOf } from "../workspace/paths.js";
import { sameAsChecked } from "./shared/checked-bytes.js";
import { parseMessagingSessionTarget } from "../session/channel-registry.js";
import { resolveMediaPath } from "./shared/media-path.js";
import { stagedName } from "./shared/staged-name.js";
import { bytesAreOfKind, notOfKind, type MediaKind } from "./shared/media-kind.js";
import { IMAGE_EXTS, IMAGE_MIME, VIDEO_EXTS, VIDEO_MIME } from "./shared/media-formats.js";

const logger = createLogger("tools.media-send");

// The bridges' own ceilings (server/bridge-media-forward.ts): a video over the
// channel's cap is refused here, before the user is told it is on its way.
const VIDEO_LIMIT_MB: Record<string, number> = { whatsapp: 16, telegram: 50 };

/** The channel this call came in on, from the trusted session stamp; a web
 *  chat has none and gets the larger limit. */
function videoLimit(args: Record<string, unknown>): { channel: string; limitMb: number } {
  const channel = parseMessagingSessionTarget(sessionIdOf(args) ?? "")?.channel ?? "";
  return { channel, limitMb: Math.min(VIDEO_LIMIT_MB[channel] ?? Infinity, mostMbTaken("send_video")) };
}

/**
 * The copy of a validated media file the chat can play: under the workspace's
 * `videos/` or `images/` folder, which the static `/videos/` and `/images/`
 * routes serve. The chat (desktop and phone) loads a media result by its name
 * under that route (tool-message-carry.ts mediaRefOf), so a file sent from
 * anywhere else showed an empty player. Live 2026-12-10: a clip in
 * ComfyUI/output/video/ was "sent" and never appeared in the phone's chat.
 * A file already in that folder under a URL-safe name is used as it is;
 * anything else is copied in under a content-hashed name. Either way the bytes
 * must be of the kind the chat will show them as (media-kind.ts), or it throws;
 * the copy is the very bytes looked at. In a chat restricted after a leak they
 * must be the bytes the call was judged by, and are copied wherever they come from, under
 * a name that says them (staged-name.ts): a file can change after it was judged.
 */
function servedMediaCopy(canonicalPath: string, kind: MediaKind, args: Record<string, unknown>): { path: string; ref: string } {
  const bytes = readValidatedFile(canonicalPath);
  if (!bytesAreOfKind(kind, bytes)) throw new Error(notOfKind(kind, basename(canonicalPath)));
  const judged = sameAsChecked(args, bytes);
  const dir = workspacePath(kind === "video" ? "videos" : "images");
  const name = basename(canonicalPath);
  const inPlace = !judged && dirname(canonicalPath).toLowerCase() === dir.toLowerCase() && /^[A-Za-z0-9._-]+$/.test(name);
  if (inPlace) return { path: canonicalPath, ref: `/${kind}s/${name}` };
  const sha = createHash("sha256").update(bytes).digest("hex");
  const staged = stagedName(name, sha, judged);
  const path = join(dir, staged);
  mkdirSync(dir, { recursive: true });
  leaveBytesAt(path, bytes);
  return { path, ref: `/${kind}s/${staged}` };
}

function resolveOrRefuse(args: Record<string, unknown>): { filePath: string } | { refused: ToolResult } {
  try {
    return { filePath: resolveMediaPath(String(args.path || ""), sessionIdOf(args)) };
  } catch (e) {
    return { refused: { content: (e as Error).message, isError: true } };
  }
}

export const sendVideoTool: ToolDefinition = {
  name: "send_video",
  effect: { class: "non-idempotent" },
  description:
    "Show a video file from this computer to the user: it plays in their chat (desktop or the phone app), and on " +
    "WhatsApp/Telegram it is sent over that channel. Use when the user asks to see, send or share a video or clip. " +
    "Supports mp4, mov, webm, mkv, avi. " +
    "WhatsApp caps at 16MB, Telegram at 50MB — enforced per channel.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the video file (absolute or relative)" },
    },
    required: ["path"],
  },
  async execute(args) {
    const resolved = resolveOrRefuse(args);
    if ("refused" in resolved) return resolved.refused;
    const { filePath } = resolved;
    if (!existsSync(filePath)) return { content: `File not found: ${filePath}`, isError: true };

    const ext = filePath.split(".").pop()?.toLowerCase() || "";
    if (!VIDEO_EXTS.has(ext)) return { content: `Not a video file: .${ext}. Supported: ${[...VIDEO_EXTS].join(", ")}.`, isError: true };

    // Bind to the VALIDATED canonical inode (realpath + O_NOFOLLOW leaf) so the
    // size check and the path forwarded to the bridge reference the inode the
    // gate approved — a symlink swapped in after the gate (R4-19) is rejected
    // here, not silently forwarded off-box. fstat the open fd (not the name) so
    // the size is read from the exact inode; emit the canonical path so the
    // bridge opens the same realpath we validated.
    let canonicalPath: string;
    let sizeMb: number;
    try {
      const opened = openValidatedRead(filePath);
      try {
        sizeMb = fstatSync(opened.fd).size / 1048576;
      } finally {
        closeSync(opened.fd);
      }
      canonicalPath = opened.canonicalPath;
    } catch (e) {
      return { content: `Failed to send ${filePath}: ${(e as Error).message}`, isError: true };
    }
    const { channel, limitMb } = videoLimit(args);
    if (sizeMb > limitMb) {
      return { content: `Video is ${sizeMb.toFixed(1)}MB — over the ${limitMb}MB ${channel || "messaging"} limit, can't send.`, isError: true };
    }

    let served: { path: string; ref: string };
    try { served = servedMediaCopy(canonicalPath, "video", args); } catch (e) {
      return { content: `Failed to stage ${canonicalPath} for the chat: ${(e as Error).message}`, isError: true };
    }
    logger.info(`[send_video] ${canonicalPath} → ${served.ref} (${sizeMb.toFixed(1)}MB)`);
    // The served ref leads: the phone reads it from the result, and history
    // keeps only the first 500 characters (same as send_file).
    return {
      content: `Sending video to the user: ${served.ref} (${sizeMb.toFixed(1)}MB) — it plays in their chat. Source: ${canonicalPath}.`,
      _media: { kind: "video", path: served.path, mime: VIDEO_MIME[ext] || "video/mp4" },
    };
  },
};


export const sendImageTool: ToolDefinition = {
  name: "send_image",
  effect: { class: "non-idempotent" },
  description:
    "Show an image FILE from this computer to the user — e.g. a screenshot you captured, or an image you " +
    "generated/saved to a file: it shows in their chat (desktop or the phone app), and on WhatsApp/Telegram it is " +
    "sent over that channel. Use when the user asks to see, send or share an image. " +
    "Supports png, jpg, gif, webp, bmp. Capped at 10MB.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the image file (absolute or relative)" },
    },
    required: ["path"],
  },
  async execute(args) {
    const resolved = resolveOrRefuse(args);
    if ("refused" in resolved) return resolved.refused;
    const { filePath } = resolved;
    if (!existsSync(filePath)) return { content: `File not found: ${filePath}`, isError: true };

    const ext = filePath.split(".").pop()?.toLowerCase() || "";
    if (!IMAGE_EXTS.has(ext)) return { content: `Not an image file: .${ext}. Supported: ${[...IMAGE_EXTS].join(", ")}.`, isError: true };

    // Same validated-inode binding as send_video: fstat the open fd (not the
    // name) and forward the canonical realpath, so the size check + the path the
    // bridge re-gates and reads reference the inode the gate approved.
    let canonicalPath: string;
    let sizeMb: number;
    try {
      const opened = openValidatedRead(filePath);
      try {
        sizeMb = fstatSync(opened.fd).size / 1048576;
      } finally {
        closeSync(opened.fd);
      }
      canonicalPath = opened.canonicalPath;
    } catch (e) {
      return { content: `Failed to send ${filePath}: ${(e as Error).message}`, isError: true };
    }
    if (sizeMb > mostMbTaken("send_image")) return { content: `Image is ${sizeMb.toFixed(1)}MB — over the ${mostMbTaken("send_image")}MB messaging limit, can't send.`, isError: true };

    let served: { path: string; ref: string };
    try { served = servedMediaCopy(canonicalPath, "image", args); } catch (e) {
      return { content: `Failed to stage ${canonicalPath} for the chat: ${(e as Error).message}`, isError: true };
    }
    logger.info(`[send_image] ${canonicalPath} → ${served.ref} (${sizeMb.toFixed(1)}MB)`);
    return {
      content: `Sending image to the user: ${served.ref} (${sizeMb.toFixed(1)}MB) — it shows in their chat. Source: ${canonicalPath}.`,
      _media: { kind: "image", path: served.path, mime: IMAGE_MIME[ext] || "image/png" },
    };
  },
};
