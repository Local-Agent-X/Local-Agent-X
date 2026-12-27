/**
 * Camera Input Tool — captures webcam frames and sends to vision model.
 * Uses ffmpeg to grab frames from the default video device.
 */

import { runFfmpeg, runFfmpegForLog } from "../ffmpeg-run.js";

/** Both entry points drive ffmpeg's DirectShow input ("-f dshow"), which only
 *  exists on Windows; elsewhere ffmpeg would fail with an opaque "Unknown
 *  input format", so say what the limit is before anything is spawned. */
function assertWindows(): void {
  if (process.platform !== "win32") {
    throw new Error(`camera_capture is Windows-only (it captures through ffmpeg's DirectShow input); this machine is ${process.platform}.`);
  }
}

export interface CaptureOptions {
  /** Video device name (Windows DirectShow). Auto-detected if omitted. */
  device?: string;
  /** Output image width */
  width?: number;
  /** Output image height */
  height?: number;
  /** Image format */
  format?: "png" | "jpg";
  /** JPEG quality (1-100) */
  quality?: number;
}

export interface CaptureResult {
  image: Buffer;
  format: string;
  width: number;
  height: number;
  deviceName: string;
}

/**
 * The video device names in ffmpeg's DirectShow listing. ffmpeg 5 and later tag
 * each device with what it carries (`"Logitech BRIO" (video)`); older ones print
 * untagged names under a "DirectShow video devices" header.
 */
export function parseVideoDevices(listing: string): string[] {
  const devices: string[] = [];
  let underVideoHeader = false;
  for (const line of listing.split(/\r?\n/)) {
    const header = /\] DirectShow (video|audio) devices/.exec(line);
    if (header) underVideoHeader = header[1] === "video";
    // "Alternative name" lines hold a quoted id, not a device of their own.
    const device = /^\[[^\]]*\]\s+"([^"]+)"(?:\s+\(([^)]*)\))?\s*$/.exec(line);
    if (device && (device[2]?.includes("video") ?? underVideoHeader)) devices.push(device[1]);
  }
  return devices;
}

/** List available video devices (Windows) */
export async function listVideoDevices(): Promise<string[]> {
  assertWindows();
  return parseVideoDevices(await runFfmpegForLog(["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], 5000));
}

/** Capture a single frame from webcam */
export async function captureFrame(options: CaptureOptions = {}): Promise<CaptureResult> {
  assertWindows();
  const format = options.format ?? "jpg";
  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const quality = options.quality ?? 85;

  const device = options.device || (await listVideoDevices())[0];
  if (!device) throw new Error("No video devices found");

  const encoder = format === "jpg"
    ? ["-c:v", "mjpeg", "-q:v", String(Math.round((100 - quality) * 31 / 100 + 1))]
    : ["-c:v", "png"];
  const image = await runFfmpeg([
    "-hide_banner", "-loglevel", "error",
    "-f", "dshow",
    "-i", `video=${device}`,
    "-frames:v", "1",
    "-s", `${width}x${height}`,
    ...encoder,
    "-f", "image2pipe", "pipe:1",
  ], null, 10_000);
  if (image.length === 0) throw new Error("Capture failed — the camera sent no picture");
  return { image, format, width, height, deviceName: device };
}
