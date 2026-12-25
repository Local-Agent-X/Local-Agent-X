// ffmpeg gdigrab → VP8 RTP capture pipeline for the live-screen feature.
//
// Reuses LAX's canonical screen-capture approach: ffmpeg gdigrab, NOT a
// PowerShell System.Drawing script (which Defender's AMSI blocks as a
// screen-grabber signature). See src/screen-capture.ts:50-54 + :111-120 for the
// single-frame gdigrab args this continuous pipeline is modeled on, and
// listMonitors() there for the capture-rectangle resolution we reuse.
//
// Difference from the screenshot path: instead of `-frames:v 1 → image2pipe`,
// we encode a continuous VP8 stream and packetize it as RTP over a loopback UDP
// port. A small UDP reader hands each datagram to the werift track via writeRtp.
// This keeps the WebRTC peer free of any ffmpeg/codec knowledge (peer.ts) and the
// capture free of any signaling knowledge — one responsibility per file.

import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createSocket, type Socket } from "node:dgram";
import { listMonitors, x11GrabArgs } from "../screen-capture.js";
import { createLogger } from "../logger.js";
import { ffmpegBin } from "../ffmpeg-bin.js";
import { BITRATE_TIERS_KBPS } from "./bitrate-ladder.js";

const logger = createLogger("screen-stream.ffmpeg");
const FFMPEG = ffmpegBin();

/** VP8 payload type / clock the offer advertises (must match the peer codec). */
export const VP8_PAYLOAD_TYPE = 96;
export const VP8_CLOCK_RATE = 90000;

export interface ScreenStreamCaptureOptions {
  /** Monitor index to capture; defaults to the primary monitor. */
  monitor?: number;
  /** Capture framerate (fps). Prototype default keeps CPU sane. */
  fps?: number;
  /** Loopback UDP port ffmpeg sends RTP to (the reader binds it). */
  rtpPort: number;
  /** Video bitrate (bitrate-ladder.ts steps it by what the phone reports). */
  bitrateKbps?: number;
}

export interface CaptureHandle {
  /** Stop ffmpeg + close the UDP reader. Idempotent. */
  stop(): void;
}

/** Resolve the capture rectangle for a monitor index (reuses listMonitors). */
function resolveTarget(monitor?: number): { x: number; y: number; width: number; height: number } {
  const monitors = listMonitors();
  if (monitor != null) {
    const m = monitors[monitor];
    if (m) return { x: m.x, y: m.y, width: m.width, height: m.height };
  }
  const primary = monitors.find((m) => m.primary) ?? monitors[0];
  return primary
    ? { x: primary.x, y: primary.y, width: primary.width, height: primary.height }
    : { x: 0, y: 0, width: 1920, height: 1080 };
}

/** Wider screens are scaled down to this: a phone shows the stream at about this
 *  width, and every extra pixel is bitrate a cellular link can't carry. */
const MAX_WIDTH = 1280;

/** Largest RTP packet ffmpeg may make: what WebRTC itself uses. The peer encrypts and
 *  forwards each one as it is, and ffmpeg's own limit (1472) comes to 1510 bytes on the
 *  wire, over the internet's 1500. Those were lost on the way from a rented server, and
 *  a keyframe is made of them: the phone stayed black while small packets arrived. */
const MAX_RTP_PACKET_BYTES = 1200;

// VP8 realtime encode → RTP tail, shared by every platform's capture input. Tuned for
// a link that may be cellular (bitrate-ladder.ts):
//   - scale to at most MAX_WIDTH, even dimensions (libvpx rejects odd ones);
//   - no lookahead, so a frame leaves as soon as it is encoded;
//   - a hard cap with a half-second buffer, so a burst (scrolling, a keyframe) can't
//     queue seconds of video in the carrier's buffers;
//   - keyframes capped at 3x an average frame, and one every 2 s, so a lost packet
//     costs at most ~2 s of smear; error-resilient mode limits how far damage spreads.
function encodeRtpArgs(rtpPort: number, fps: number, bitrateKbps: number): string[] {
  return [
    "-vf", `scale='trunc(min(${MAX_WIDTH},iw)/2)*2':-2`,
    "-pix_fmt", "yuv420p",
    "-c:v", "libvpx",
    "-deadline", "realtime",
    "-cpu-used", "8",
    "-lag-in-frames", "0",
    "-error-resilient", "default",
    "-b:v", `${bitrateKbps}k`,
    "-maxrate", `${bitrateKbps}k`,
    "-bufsize", `${Math.round(bitrateKbps / 2)}k`,
    "-max-intra-rate", "300",
    "-g", String(fps * 2),
    "-payload_type", String(VP8_PAYLOAD_TYPE),
    "-f", "rtp", `rtp://127.0.0.1:${rtpPort}?pkt_size=${MAX_RTP_PACKET_BYTES}`,
  ];
}

/** Windows: gdigrab region capture → VP8/RTP. */
export function buildFfmpegArgs(target: { x: number; y: number; width: number; height: number }, fps: number, rtpPort: number, bitrateKbps: number): string[] {
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "gdigrab",
    "-framerate", String(fps),
    "-offset_x", String(Math.round(target.x)),
    "-offset_y", String(Math.round(target.y)),
    "-video_size", `${Math.round(target.width)}x${Math.round(target.height)}`,
    "-i", "desktop",
    ...encodeRtpArgs(rtpPort, fps, bitrateKbps),
  ];
}

/** macOS: avfoundation whole-screen capture → VP8/RTP. Captures the full screen
 *  device (no region crop). Output `-r` sets the frame rate so we don't have to
 *  match an avfoundation-supported input framerate (which it often rejects). */
export function buildMacFfmpegArgs(screenIndex: string, fps: number, rtpPort: number, bitrateKbps: number): string[] {
  return [
    "-hide_banner", "-loglevel", "error",
    "-f", "avfoundation",
    "-capture_cursor", "1",
    // Pin the input to a format avfoundation actually offers for screen capture.
    // WITHOUT this, ffmpeg negotiates yuv420p (what the VP8 output wants) straight
    // from the device, which rejects it ("pixel format yuv420p not supported by
    // the input device") and the capture process dies — the live view freezes on
    // its last frame. uyvy422 is the device's native/first-listed screen format on
    // macOS; encodeRtpArgs converts it to yuv420p for libvpx in the filter graph.
    "-pixel_format", "uyvy422",
    "-i", `${screenIndex}:none`,
    "-r", String(fps),
    ...encodeRtpArgs(rtpPort, fps, bitrateKbps),
  ];
}

/** Linux: x11grab region capture → VP8/RTP. */
export function buildLinuxFfmpegArgs(target: { x: number; y: number; width: number; height: number }, fps: number, rtpPort: number, bitrateKbps: number): string[] {
  return [
    "-hide_banner", "-loglevel", "error",
    ...x11GrabArgs(target, fps),
    ...encodeRtpArgs(rtpPort, fps, bitrateKbps),
  ];
}

/** Why this Linux machine has no screen ffmpeg can capture, or null when it has
 *  one. Wayland lets no program read the screen this way: x11grab would stream
 *  black. */
export function noLinuxScreenReason(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.WAYLAND_DISPLAY) return "Live screen can't show a Wayland desktop. Sign in to that computer with an X11 (Xorg) session to use it.";
  if (!env.DISPLAY) return "This Agent X runs on a computer without a screen, so there is nothing to show.";
  return null;
}

/** The capture command for this platform's screen. */
async function captureArgs(monitor: number | undefined, fps: number, rtpPort: number, bitrateKbps: number): Promise<string[]> {
  if (IS_MAC) return buildMacFfmpegArgs(await avfScreenIndex(), fps, rtpPort, bitrateKbps);
  if (process.platform !== "linux") return buildFfmpegArgs(resolveTarget(monitor), fps, rtpPort, bitrateKbps);
  const reason = noLinuxScreenReason();
  if (reason) throw new Error(reason);
  return buildLinuxFfmpegArgs(resolveTarget(monitor), fps, rtpPort, bitrateKbps);
}

const IS_MAC = process.platform === "darwin";

/** Cached avfoundation "Capture screen" device index (macOS). */
let cachedScreenIndex: string | null = null;

/**
 * Discover the avfoundation screen-capture device index (macOS). avfoundation
 * lists devices to stderr and exits with an error in list mode — we parse the
 * "[N] Capture screen 0" line. Cached; LAX_AVF_SCREEN_INDEX overrides; falls
 * back to "1" (device 0 is usually the camera).
 */
async function avfScreenIndex(): Promise<string> {
  const override = process.env.LAX_AVF_SCREEN_INDEX;
  if (override) return override;
  if (cachedScreenIndex) return cachedScreenIndex;
  cachedScreenIndex = await new Promise<string>((resolve) => {
    let out = "";
    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(FFMPEG, ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""]);
    } catch {
      resolve("1");
      return;
    }
    proc.stderr.on("data", (d: Buffer) => { out += d.toString(); });
    proc.on("error", () => resolve("1"));
    proc.on("exit", () => {
      const m = out.match(/\[(\d+)\]\s+Capture screen/);
      resolve(m ? m[1] : "1");
    });
  });
  return cachedScreenIndex;
}

// The OS screen-capture device is a single shared resource (avfoundation
// "Capture screen 0" on macOS, gdigrab desktop on Windows). Two captures running
// at once contend for it and starve BOTH into black/frozen frames — the actual
// cause of the 2026-06-20 black live-screen, where stacked sessions/processes
// fought over the one device. Hold it for a single capture at a time.
let captureDeviceHeld = false;

/**
 * SIGKILL any screen-capture ffmpeg ORPHANED by a prior process generation
 * before we spawn our own. captureDeviceHeld only tracks captures this process
 * started — an OTA restart or crash leaves the old ffmpeg child running, and the
 * new process can't see it, so it spawns a second one and the two starve the
 * singleton device into frozen frames (the exact recurrence we hit). Matched by
 * our distinctive screen-grab signature (avfoundation/x11grab → loopback RTP) so
 * no unrelated ffmpeg is ever touched. -9 because ffmpeg ignores SIGTERM
 * mid-capture. POSIX only; Windows gdigrab reaping is a follow-up (taskkill can't
 * match on args). Best-effort: a non-match exits 1, pkill may be absent — both fine.
 */
function reapOrphanCaptures(): void {
  if (process.platform === "win32") return;
  // Never shell out to pkill from the test runner — startCapture's unit tests
  // drive it for real, and a sweep there would kill a developer's live capture.
  if (process.env.VITEST) return;
  try {
    execFileSync("pkill", ["-9", "-f", "ffmpeg.*-f (avfoundation|x11grab).*-f rtp"], { timeout: 2000 });
  } catch {
    /* nothing matched / pkill unavailable */
  }
}

/** What the phone is told when ffmpeg ends before stop(). A screen has no end, so any
 *  exit means capture died. A crash or an out-of-memory kill has a signal and no code. */
export function captureEndedMessage(code: number | null, signal: NodeJS.Signals | null): string {
  if (code === null) return `Screen capture was stopped by the system (ffmpeg ${signal ?? "ended"}). The computer may be out of memory; retry.`;
  if (IS_MAC && code !== 0) return `Screen capture failed (ffmpeg exit ${code}). On macOS, grant Screen Recording to Local Agent X in System Settings → Privacy & Security → Screen Recording, then retry.`;
  return `Screen capture ended unexpectedly (ffmpeg exit ${code}).`;
}

/**
 * Start the capture pipeline. ffmpeg streams VP8 RTP to a loopback UDP port; the
 * bound reader forwards every datagram to `onRtp` (which the peer writes to the
 * track). Errors surface via `onError` so the session can fail cleanly — never a
 * silent stall (constitution §12).
 */
export function startCapture(
  options: ScreenStreamCaptureOptions,
  onRtp: (packet: Buffer) => void,
  onError: (message: string) => void,
): CaptureHandle {
  // Refuse a second concurrent capture rather than silently blacking out the
  // active stream (e.g. a second paired device, or a reconnect race). Deferred so
  // the caller has the (no-op) handle in hand before the error propagates.
  if (captureDeviceHeld) {
    queueMicrotask(() =>
      onError("The screen is already being streamed to another device. Stop that live view first."),
    );
    return { stop() {} };
  }
  captureDeviceHeld = true;

  const fps = options.fps ?? 15;
  const bitrateKbps = options.bitrateKbps ?? BITRATE_TIERS_KBPS[0];

  const sock: Socket = createSocket("udp4");
  let proc: ChildProcessWithoutNullStreams | null = null;
  let stopped = false;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    captureDeviceHeld = false;
    try {
      proc?.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    proc = null;
    try {
      sock.close();
    } catch {
      /* already closed */
    }
  };

  sock.on("message", (msg) => {
    if (stopped) return;
    try {
      onRtp(msg);
    } catch (e) {
      logger.warn(`[screen-stream] onRtp threw: ${(e as Error).message}`);
    }
  });
  sock.on("error", (e) => {
    if (stopped) return;
    onError(`Screen RTP socket error: ${e.message}`);
    stop();
  });

  const launch = async (): Promise<void> => {
    if (stopped) return;
    // Reap any orphan from a prior process generation right before we take the
    // singleton device. Placed AFTER the stopped-guard so the mutex unit test
    // (which stops its handles pre-launch) never reaches it.
    reapOrphanCaptures();
    let args: string[];
    try {
      args = await captureArgs(options.monitor, fps, options.rtpPort, bitrateKbps);
    } catch (e) {
      onError((e as Error).message);
      stop();
      return;
    }
    if (stopped) return;
    try {
      proc = spawn(FFMPEG, args, { windowsHide: true });
    } catch (e) {
      onError(`Failed to start screen capture: ${(e as Error).message}`);
      stop();
      return;
    }
    proc.stderr.on("data", (d: Buffer) => {
      const line = d.toString().trim();
      if (line) logger.warn(`[screen-stream] ffmpeg: ${line.slice(0, 200)}`);
    });
    proc.on("error", (e) => {
      if (stopped) return;
      onError(`Screen capture process error: ${e.message}`);
      stop();
    });
    proc.on("exit", (code, signal) => {
      if (stopped) return;
      onError(captureEndedMessage(code, signal));
      stop();
    });
  };

  sock.bind(options.rtpPort, "127.0.0.1", () => {
    if (stopped) return;
    void launch();
  });

  return { stop };
}
