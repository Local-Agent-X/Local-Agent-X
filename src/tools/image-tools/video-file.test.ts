// A saved clip's real frame size comes from its own MP4 header, and its
// closing frame is saved beside it when ffmpeg can; without ffmpeg the caller
// is told why there is no frame. ffmpeg is mocked: no process is started.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { onlyThisInput } from "../../ffmpeg-input.js";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let ffmpeg: (args: string[]) => Promise<Buffer> = async () => Buffer.alloc(0);
const ffmpegCalls: string[][] = [];
vi.mock("../../ffmpeg-run.js", () => ({
  runFfmpeg: (args: string[]) => { ffmpegCalls.push(args); return ffmpeg(args); },
}));

const { mp4FrameSize, saveLastFrame } = await import("./video-file.js");

/** An MP4 box: 32-bit size, four-character type, body. */
function box(type: string, ...body: Buffer[]): Buffer {
  const payload = Buffer.concat(body);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, payload]);
}
/** A version-0 track header: 84 bytes ending in width and height as 16.16. */
function tkhd(width: number, height: number): Buffer {
  const body = Buffer.alloc(84);
  body.writeUInt32BE(width * 65536, 76);
  body.writeUInt32BE(height * 65536, 80);
  return box("tkhd", body);
}
const track = (width: number, height: number): Buffer => box("trak", tkhd(width, height), box("mdia", Buffer.alloc(12)));

describe("mp4FrameSize", () => {
  it("reads the video track's size, wherever moov sits in the file", () => {
    const moov = box("moov", box("mvhd", Buffer.alloc(100)), track(1920, 1080));
    expect(mp4FrameSize(Buffer.concat([box("ftyp", Buffer.from("isom0000")), moov, box("mdat", Buffer.alloc(64))]))).toEqual({ width: 1920, height: 1080 });
    expect(mp4FrameSize(Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("mdat", Buffer.alloc(64)), moov]))).toEqual({ width: 1920, height: 1080 });
  });

  it("skips an audio track, whose header is 0x0", () => {
    const moov = box("moov", track(0, 0), track(848, 480));
    expect(mp4FrameSize(moov)).toEqual({ width: 848, height: 480 });
  });

  it("reads a box that uses the 64-bit size form", () => {
    const inner = Buffer.concat([box("mvhd", Buffer.alloc(100)), track(1280, 720)]);
    const head = Buffer.alloc(16);
    head.writeUInt32BE(1, 0);
    head.write("moov", 4, "latin1");
    head.writeBigUInt64BE(BigInt(16 + inner.length), 8);
    expect(mp4FrameSize(Buffer.concat([head, inner]))).toEqual({ width: 1280, height: 720 });
  });

  it("is null for bytes that are not an MP4, a truncated one, or one with no sized track", () => {
    expect(mp4FrameSize(Buffer.alloc(0))).toBeNull();
    expect(mp4FrameSize(Buffer.from("this is not a video file at all"))).toBeNull();
    const whole = box("moov", track(1920, 1080));
    expect(mp4FrameSize(whole.subarray(0, whole.length - 10))).toBeNull();
    expect(mp4FrameSize(box("moov", track(0, 0)))).toBeNull();
  });
});

describe("saveLastFrame", () => {
  let dir = "";
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "lax-video-file-")); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  beforeEach(() => { ffmpegCalls.length = 0; });

  it("writes the closing frame beside the clip and returns its path", async () => {
    const clip = join(dir, "grok_1.mp4");
    writeFileSync(clip, "mp4");
    ffmpeg = async (args) => { writeFileSync(args[args.length - 1], "png"); return Buffer.alloc(0); };
    const saved = await saveLastFrame(clip);
    expect(saved).toEqual({ path: join(dir, "grok_1_last.png") });
    expect(existsSync(join(dir, "grok_1_last.png"))).toBe(true);
    // The final second is decoded and each frame overwrites the one before.
    expect(ffmpegCalls).toEqual([["-loglevel", "error", "-y", "-sseof", "-1", ...onlyThisInput(clip), "-update", "1", join(dir, "grok_1_last.png")]]);
  });

  it("says ffmpeg is not available when it cannot be started", async () => {
    ffmpeg = async () => { throw new Error("ffmpeg spawn error: spawn ffmpeg ENOENT"); };
    expect(await saveLastFrame(join(dir, "grok_2.mp4"))).toEqual({ reason: "ffmpeg is not available (ffmpeg spawn error: spawn ffmpeg ENOENT)" });
  });

  it("gives ffmpeg's own failure, and notices a run that wrote nothing", async () => {
    ffmpeg = async () => { throw new Error("ffmpeg exited with code 1: moov atom not found"); };
    expect(await saveLastFrame(join(dir, "grok_3.mp4"))).toEqual({ reason: "ffmpeg exited with code 1: moov atom not found" });
    ffmpeg = async () => Buffer.alloc(0);
    expect(await saveLastFrame(join(dir, "grok_4.mp4"))).toEqual({ reason: "ffmpeg wrote no frame" });
  });
});
