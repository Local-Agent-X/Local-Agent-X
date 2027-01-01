// ffmpeg and ffprobe are given one file and open that one. The last block runs
// the real programs, which come with the app's packages.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import fg from "fast-glob";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeFileSegmentToPcm16, decodeOggToPcm16, encodeWavToOgg } from "./bridge-voice/audio-codec.js";
import { ffmpegBin, ffprobeBin } from "./ffmpeg-bin.js";
import { FFMPEG_STDIN, onlyThisInput } from "./ffmpeg-input.js";
import { probeMedia, runFfmpeg } from "./ffmpeg-run.js";
import { sampleVideoFrames } from "./tools/video-frames.js";

describe("onlyThisInput", () => {
  it("limits what is read to a file or stdin, and to containers, before it names the input", () => {
    for (const [source, protocol] of [["C:/a/clip.mp4", "file"], [FFMPEG_STDIN, "pipe"]]) {
      const args = onlyThisInput(source);
      expect(args.slice(-2)).toEqual(["-i", source]);
      expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe(protocol);
      const readers = args[args.indexOf("-format_whitelist") + 1].split(",");
      for (const list of ["hls", "concat", "dash", "sdp", "rtsp", "webm_dash_manifest", "imf", "image2", "avisynth", "vapoursynth", "lavfi"]) expect(readers).not.toContain(list);
    }
  });

  it("is where every run that is given a file takes its input from", async () => {
    // What else follows an `-i`: devices, and other programs' flags.
    const DEVICES = ["src/screen-capture.ts", "src/screen-stream/ffmpeg-capture.ts", "src/tools/camera-tool.ts", "src/voice/continuous-listen.ts"];
    const users = (await fg("src/**/*.ts", { ignore: ["**/*.test.ts", "**/*.test-helper.ts"] }))
      .filter((path) => { const code = readFileSync(path, "utf8"); return /ffmpeg|ffprobe/i.test(code) && /["']-i["']/.test(code); });
    expect(users.sort()).toEqual(["src/ffmpeg-input.ts", ...DEVICES].sort());
  });
});

const REAL = isAbsolute(ffmpegBin()) && isAbsolute(ffprobeBin());
describe.skipIf(!REAL)("the real programs", () => {
  const dir = mkdtempSync(join(tmpdir(), "lax-ffmpeg-input-")), at = (name: string): string => join(dir, name);
  const SOUND = ["-f", "lavfi", "-i", "sine=d=1"], PICTURE = ["-f", "lavfi", "-i", "testsrc=s=64x48:r=10:d=1"];
  const VIDEOS = ["mp4", "mov", "webm", "mkv", "avi", "m4v"], AUDIO = ["mp3", "m4a", "wav", "ogg", "oga", "opus", "flac", "aac", "wma", "aiff"];
  beforeAll(async () => {
    const make = (args: string[]): Promise<Buffer> => runFfmpeg(["-loglevel", "error", "-y", ...args], null, 60_000);
    for (const ext of VIDEOS) await make([...PICTURE, ...SOUND, "-shortest", at(`clip.${ext}`)]);
    for (const ext of AUDIO) await make([...SOUND, at(`sound.${ext}`)]);
    await make([...PICTURE, ...SOUND, "-shortest", "-f", "mpegts", at("part.ts")]);
  }, 120_000);
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it.each(VIDEOS)("still read a %s", async (ext) => {
    expect(await probeMedia(at(`clip.${ext}`))).toMatchObject({ hasVideo: true, hasAudio: true });
    expect((await sampleVideoFrames(at(`clip.${ext}`), 1)).frames).toHaveLength(1);
  }, 60_000);

  it.each(AUDIO)("still read a %s", async (ext) => {
    expect(await probeMedia(at(`sound.${ext}`))).toMatchObject({ hasAudio: true });
    expect((await decodeFileSegmentToPcm16(at(`sound.${ext}`), 0, 1)).length).toBeGreaterThan(8_000);
  }, 60_000);

  it("still turn a voice note both ways over stdin", async () => {
    expect((await decodeOggToPcm16(await encodeWavToOgg(readFileSync(at("sound.wav"))))).length).toBeGreaterThan(8_000);
  }, 60_000);

  it.each([
    ["a stream playlist", "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.0,\npart.ts\n#EXT-X-ENDLIST\n"],
    ["a cut list", "ffconcat version 1.0\nfile clip.mp4\n"],
  ])("open nothing %s names, whatever it is called", async (_what, text) => {
    // Under its own extension too: a newer ffmpeg passes over a playlist called
    // .mp4 by itself, so there only the name .m3u8 tries the limit. How a refusal
    // is worded differs between versions; that it is one does not.
    for (const name of ["list.mp4", "list.wav", "list.m3u8"]) {
      writeFileSync(at(name), text);
      await expect(probeMedia(at(name))).rejects.toThrow(/exited with code/);
      await expect(decodeFileSegmentToPcm16(at(name), 0, 1)).rejects.toThrow(/exited with code/);
    }
    await expect(decodeOggToPcm16(Buffer.from(text))).rejects.toThrow(/exited with code/);
  }, 60_000);
});
