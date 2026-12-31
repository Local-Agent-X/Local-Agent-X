import { existsSync } from "node:fs";
import type { ToolDefinition } from "../types.js";
import { createLogger } from "../logger.js";
// Resolve caller paths the SAME way SecurityLayer's file-access gate does
// (workspace anchored, no ~ expansion) so the gated path == the opened path.
import { resolveAgentPath, sessionIdOf } from "../workspace/paths.js";
import { frameLine, frameOf, recordFrame, screenOf } from "./computer-frame.js";
import { openValidatedRead } from "../security/layer/index.js";
import { readAsChecked } from "./shared/checked-bytes.js";
import { detectMime } from "./shared/image-binary-meta.js";
import { bytesAreOfKind } from "./shared/media-kind.js";
import { wrapExternalContent } from "../sanitize.js";

const logger = createLogger("tools.vision");

// What the vision providers decode (jpeg/png/gif/webp); the byte sniff below
// (detectMime) knows the same set, so the two can't disagree on a file.
const VIEWABLE_EXTS = ["jpg", "jpeg", "png", "gif", "webp"];

export const viewImageTool: ToolDefinition = {
  name: "view_image",
  compactDescription: "Look at a local image file (jpg, png, gif, webp) and analyze it, when the user asks you to look at or review an image.",
  description:
    "View/analyze a local image file. Reads the image from disk and returns it for visual analysis. " +
    "Use this when the user asks you to look at, review, or analyze an image file on their computer. " +
    `Supports: ${VIEWABLE_EXTS.join(", ")} (bmp and other formats are not accepted by the vision models — convert first).`,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the image file (absolute or relative)" },
      question: { type: "string", description: "What to analyze about the image (default: describe it)" },
    },
    required: ["path"],
  },
  async execute(args) {
    const { existsSync } = await import("node:fs");

    const filePath = resolveAgentPath(String(args.path), sessionIdOf(args));
    if (!existsSync(filePath)) return { content: `File not found: ${filePath}`, isError: true };

    const ext = filePath.split(".").pop()?.toLowerCase() || "";
    if (!VIEWABLE_EXTS.includes(ext)) return { content: `Not a viewable image file: .${ext} (supported: ${VIEWABLE_EXTS.join(", ")})`, isError: true };

    try {
      // Read the VALIDATED canonical inode (realpath + O_NOFOLLOW leaf) — closes
      // this sink's R4-19 leg, so a symlink swapped in after the gate is rejected
      // here instead of base64-shipped off-box to the vision provider.
      const data = readAsChecked(args, filePath);

      // Magic-byte content gate (R4-20): the extension is attacker-controlled —
      // a renamed secret/sqlite/json `foo.png` passes the .png check but is NOT
      // an image. Sniff the bytes with the SAME detector the content tools use
      // and reject anything that isn't a real, allowed image type, so non-image
      // bytes never base64-ship to the vision API.
      const mime = detectMime(data);
      if (!mime || !bytesAreOfKind("image", data)) {
        return { content: `Not an image: ${filePath} (extension .${ext} but bytes are ${mime ?? "unrecognized"}). Refusing to send to the vision model.`, isError: true };
      }

      const b64 = data.toString("base64");
      const question = String(args.question || "Describe this image in detail.");

      return {
        content: `File: ${filePath}\nQuestion: ${question}\n\nPlease analyze this image.`,
        _image: { mime, b64, path: filePath, question },
      } as any;
    } catch (e) {
      return { content: `Failed to read image: ${(e as Error).message}`, isError: true };
    }
  },
};


/** What a capture says when this session also has a live in-app browser
 *  view: the whole monitor is not how to see or drive that pane. A note, not
 *  a refusal: the user may have asked for their own screen, and a deny built
 *  on the guess that the agent meant its pane refused one who had (2026-12-15).
 *  Clicking the pane by coordinates stays gated (kill-switch-gates.ts). */
export async function inAppViewNote(sessionId: string | undefined): Promise<string> {
  try {
    const { hasInAppBackend } = await import("../browser/instance.js");
    if (!hasInAppBackend(sessionId || "default")) return "";
  } catch {
    return ""; // no browser subsystem in this process: no pane to point at
  }
  return "\nNote: this session also has an in-app browser view open. If you meant that page, `browser` {action:'screenshot'} shows it with refs to click; never click it by screen coordinates.";
}

export const screenCaptureTool: ToolDefinition = {
  name: "screen_capture",
  description:
    "Screenshot the user's PHYSICAL MONITOR (Windows desktop, their apps, their taskbar). " +
    "ONLY for looking at the user's own screen / desktop apps / windows outside our browser. " +
    "DO NOT use for web pages, URLs, or sites you want to read or interact with — for ANY " +
    "website/web-app task (DNS setup, form filling, login, reading a page) use `browser` with " +
    "action:'snapshot' instead. browser's snapshot gives structured refs you can click/fill; " +
    "screen_capture just gives a flat image with no interaction handles. " +
    "To see the in-app browser pane, use `browser` {action:'screenshot'}, which gives refs you can click; never " +
    "click the pane by screen coordinates. " +
    "If the user mentions a non-primary display (\"second screen\", \"other monitor\", \"my laptop screen\"), " +
    "OR if the app they want isn't on monitor 0, call `list_monitors` FIRST to see what's connected, " +
    "then pass the right `monitor` index. Do NOT guess monitor:0 when the user hints at a different screen. " +
    "On WhatsApp/Telegram the freshly captured screenshot is delivered to the user automatically — do NOT " +
    "also call send_image for it (that double-sends, and reusing an earlier screenshot path sends a stale shot).",
  parameters: {
    type: "object",
    properties: {
      monitor: { type: "number", description: "Monitor index, counted from 0. People count from 1, so 'monitor 1' / 'first monitor' is index 0 and 'monitor 2' / 'second monitor' is index 1: subtract 1 from the number the user says. The primary display is not always index 0; list_monitors shows which index is primary and which physical screen each index maps to. Omit this field to capture the primary display." },
      region: {
        type: "object",
        description: "ADVANCED — almost never needed. OMIT this field for a full-screen capture (which is what the user wants 99% of the time). When present, captures a sub-rectangle. Coords are RELATIVE to the chosen `monitor`'s top-left (NOT global virtual-screen coords). If `monitor` is omitted, region is relative to the primary screen. Do NOT include this field with zeros, placeholders, or values that span the whole screen — those are signs you should be omitting it. width and height MUST both be > 0 if provided.",
        properties: {
          x: { type: "number", description: "Left edge in pixels, relative to the chosen monitor" },
          y: { type: "number", description: "Top edge in pixels, relative to the chosen monitor" },
          width: { type: "number", description: "Region width in pixels (must be > 0)" },
          height: { type: "number", description: "Region height in pixels (must be > 0)" },
        },
        required: ["x", "y", "width", "height"],
      },
      scale: { type: "number", description: "Scale factor 0.1-1.0 to reduce image size (default 0.5). Lower = smaller file." },
      question: { type: "string", description: "What to analyze about the screen (default: describe it)" },
    },
    required: [],
  },
  async execute(args) {
    try {
      const { captureScreenSmart, listMonitors } = await import("../screen-capture.js");
      const scale = Math.min(1, Math.max(0.1, Number(args.scale) || 0.5));
      const monitorArg = args.monitor != null ? Number(args.monitor) : undefined;
      logger.info(`[screen_capture] monitor=${monitorArg ?? "<primary>"} scale=${scale} region=${args.region ? "set" : "none"}`);
      // Routes through Electron main (holds the macOS Screen Recording grant); see its doc.
      const result = await captureScreenSmart({
        monitor: monitorArg,
        region: args.region as any,
        format: "jpg",
        quality: 80,
        scale,
      });
      // Resolve which monitor was actually captured. listMonitors() so the
      // tool result tells the agent which physical screen it just saw + the
      // full list of OTHER monitors available — without this metadata the
      // agent has no way to know whether monitor=0 was the laptop screen
      // or the external display, and on subsequent "show me the OTHER
      // monitor" requests it has to guess. The WhatsApp-vs-Telegram bug
      // ("WhatsApp shows the same image for monitor 1 vs 2") was the
      // agent guessing wrong because there was no monitor context in the
      // tool result. Telegram only worked because earlier turns had
      // accumulated list_monitors output in conversation history; a fresh
      // WhatsApp session lacked that context.
      let captureMeta = "";
      let frameNote = "";
      let screen: ReturnType<typeof screenOf> | undefined;
      try {
        const monitors = listMonitors();
        const captured = (monitorArg != null)
          ? monitors.find(m => m.index === monitorArg)
          : monitors.find(m => m.primary);
        if (captured) {
          // What this image covers, so the computer tool can take its pixels
          // (space:"screenshot"): a region is its own small rectangle.
          const r = args.region as { x: number; y: number; width: number; height: number } | undefined;
          const covered = r ? { index: captured.index, x: captured.x + r.x, y: captured.y + r.y, width: r.width, height: r.height } : captured;
          const frame = frameOf(covered, result);
          recordFrame(sessionIdOf(args) ?? "default", frame);
          frameNote = `\n${frameLine(frame)}`;
          screen = screenOf(frame, r !== undefined);
          captureMeta = `Captured Monitor ${captured.index + 1} (tool index=${captured.index}) — ${captured.name}${captured.primary ? " (PRIMARY)" : ""} ${captured.width}x${captured.height}.`;
        }
        if (monitors.length > 1) {
          const others = monitors
            .filter(m => m.index !== captured?.index)
            .map(m => `Monitor ${m.index + 1} (tool index=${m.index}): ${m.name}${m.primary ? " (primary)" : ""} ${m.width}x${m.height}`)
            .join("; ");
          if (others) captureMeta += ` Other monitors: ${others}.`;
        }
      } catch { /* metadata is best-effort — never break the capture */ }
      const b64 = result.image.toString("base64");
      const question = String(args.question || "Describe what's on the screen.");
      const paneNote = await inAppViewNote(sessionIdOf(args));
      return {
        content: `${captureMeta}\nScreen capture: ${result.width}x${result.height}${frameNote}${paneNote}\nQuestion: ${question}\n\nPlease analyze this screenshot.`,
        _image: { mime: "image/jpeg", b64, path: "screen-capture", question, ...(screen ? { screen } : {}) },
      } as any;
    } catch (e) {
      return { content: `Screen capture failed: ${(e as Error).message}`, isError: true };
    }
  },
};

export const listMonitorsTool: ToolDefinition = {
  name: "list_monitors",
  description:
    "List physical monitors connected to the user's machine. Returns each monitor with both " +
    "its user-facing label ('Monitor 1', 'Monitor 2') AND its 0-based tool index. Call this " +
    "BEFORE screen_capture when the user references a non-primary display (e.g. 'second screen', " +
    "'my laptop', 'other monitor') so you know which 0-based `monitor` index to target.",
  parameters: { type: "object", properties: {}, required: [] },
  async execute() {
    try {
      const { listMonitors } = await import("../screen-capture.js");
      const monitors = listMonitors();
      if (monitors.length === 0) return { content: "No monitors detected." };
      // Show BOTH the 1-based label users say in natural language AND the
      // 0-based index the tool wants. Without the dual labeling the agent
      // routinely passed `monitor=1` for "monitor 1" and got monitor index
      // 1 (the second physical screen) instead of index 0 — the visible
      // failure was "asked for monitor 1, got monitor 2" until the user
      // realized they needed to subtract 1.
      const lines = monitors.map(m =>
        `Monitor ${m.index + 1} (tool index=${m.index}): ${m.name} — ${m.width}x${m.height}${m.primary ? " (PRIMARY)" : ""}`
      );
      return {
        content:
          `Monitors (${monitors.length}):\n${lines.join("\n")}\n\n` +
          `When passing the \`monitor\` arg to screen_capture, use the 0-based "tool index" above. ` +
          `User says "monitor 1" → pass \`monitor: 0\`. User says "monitor 2" → pass \`monitor: 1\`.`,
      };
    } catch (e) {
      return { content: `list_monitors failed: ${(e as Error).message}`, isError: true };
    }
  },
};

export const cameraCaptureTool: ToolDefinition = {
  name: "camera_capture",
  description:
    "Take a photo from this computer's webcam — the desktop's, never the phone's camera. Returns the image for visual analysis. " +
    "Use this when the user at this computer asks you to see them, take a photo, or use the camera. " +
    "Windows only (captures through ffmpeg's DirectShow input) — refused on macOS and Linux. " +
    "On WhatsApp/Telegram the captured photo is delivered to the user automatically — do NOT also call send_image for it.",
  parameters: {
    type: "object",
    properties: {
      device: { type: "string", description: "Video device name (auto-detected if omitted)" },
      question: { type: "string", description: "What to analyze about the image (default: describe it)" },
    },
    required: [],
  },
  async execute(args) {
    try {
      const { captureFrame } = await import("./camera-tool.js");
      const result = await captureFrame({
        device: args.device ? String(args.device) : undefined,
        format: "jpg",
        quality: 85,
      });
      const b64 = result.image.toString("base64");
      const question = String(args.question || "Describe what you see.");
      return {
        content: `Camera: ${result.deviceName} (${result.width}x${result.height})\nQuestion: ${question}\n\nPlease analyze this image.`,
        _image: { mime: "image/jpeg", b64, path: "camera-capture", question },
      } as any;
    } catch (e) {
      return { content: `Camera capture failed: ${(e as Error).message}`, isError: true };
    }
  },
};

export const ocrTool: ToolDefinition = {
  name: "ocr",
  description:
    "Extract text from an image using OCR (Tesseract, on this computer). " +
    "Use this when the user asks to read text from an image, screenshot, or photo.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the image file" },
      language: { type: "string", description: "OCR language (default and only installed: eng)." },
    },
    required: ["path"],
  },
  async execute(args) {
    try {
      const filePath = resolveAgentPath(String(args.path), sessionIdOf(args));
      if (!existsSync(filePath)) return { content: `File not found: ${filePath}`, isError: true };
      // Read through the validated canonical inode (realpath + O_NOFOLLOW
      // leaf) and hand the OCR engine those bytes, so a symlink swapped in
      // after the gate (R4-19) is never OCR'd.
      const { fd, canonicalPath } = openValidatedRead(filePath);
      const { closeSync, readFileSync } = await import("node:fs");
      let bytes: Buffer;
      try { bytes = readFileSync(fd); } finally { closeSync(fd); }
      const { recognizeText } = await import("./ocr-tool.js");
      const result = await recognizeText(bytes, args.language ? String(args.language) : undefined);
      if (!result.text) return { content: "No text detected in image.", isError: false };
      // Text read off an image is the image's author talking, not the user.
      return { content: `OCR Result (${result.processingMs}ms, lang=${result.language}):\n\n${wrapExternalContent(result.text, "ocr", { file: canonicalPath })}` };
    } catch (e) {
      return { content: `OCR failed: ${(e as Error).message}`, isError: true };
    }
  },
};
