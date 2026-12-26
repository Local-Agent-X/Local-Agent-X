import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { parseProbeOutput, runFfmpeg, runFfmpegForLog } from "./ffmpeg-run.js";

// Node stands in for ffmpeg: a real process that writes to stderr and exits non-zero.
describe("a run that ends with an error exit", () => {
  const FAILS = ["-e", "process.stderr.write('x'.repeat(300) + 'END'); process.exitCode = 1;"];
  beforeEach(() => { vi.stubEnv("LAX_FFMPEG", process.execPath); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("is a failure to runFfmpeg", async () => {
    await expect(runFfmpeg(FAILS, null, 30_000)).rejects.toThrow(/exited with code 1: x+$/);
  });

  it("gives runFfmpegForLog everything that was printed", async () => {
    expect(await runFfmpegForLog(FAILS, 30_000)).toBe("x".repeat(300) + "END");
  });

  it("still rejects from runFfmpegForLog when it hangs or cannot start", async () => {
    await expect(runFfmpegForLog(["-e", "setInterval(() => {}, 1000)"], 300)).rejects.toThrow(/timed out/);
    vi.stubEnv("LAX_FFMPEG", "no-such-ffmpeg-binary");
    await expect(runFfmpegForLog([], 5_000)).rejects.toThrow(/spawn error/);
  });
});

// ffprobe's `default=noprint_wrappers=1` output is order-independent and lists
// one codec_type per stream. The parse has to survive: audio-only files, files
// whose container declares no duration (N/A on some streamed mp4s), and the
// stream lines arriving before or after the format line.
describe("parseProbeOutput", () => {
  it("reads duration and both stream kinds from a normal video", () => {
    const probe = parseProbeOutput("codec_type=video\ncodec_type=audio\nduration=12.480000\n");
    expect(probe).toEqual({ durationSec: 12.48, hasVideo: true, hasAudio: true });
  });

  it("marks an audio-only file as having no video track", () => {
    const probe = parseProbeOutput("codec_type=audio\nduration=90.5\n");
    expect(probe.hasVideo).toBe(false);
    expect(probe.hasAudio).toBe(true);
  });

  it("reports duration 0 — not NaN — when the container declares none", () => {
    const probe = parseProbeOutput("codec_type=audio\nduration=N/A\n");
    expect(probe.durationSec).toBe(0);
    expect(probe.hasAudio).toBe(true);
  });

  it("reports duration 0 when the duration line is absent entirely", () => {
    expect(parseProbeOutput("codec_type=video\n").durationSec).toBe(0);
  });

  it("tolerates CRLF output", () => {
    const probe = parseProbeOutput("codec_type=video\r\ncodec_type=audio\r\nduration=3.0\r\n");
    expect(probe).toEqual({ durationSec: 3, hasVideo: true, hasAudio: true });
  });

  it("does not treat a zero duration as a usable length", () => {
    expect(parseProbeOutput("duration=0.000000\ncodec_type=audio\n").durationSec).toBe(0);
  });
});
