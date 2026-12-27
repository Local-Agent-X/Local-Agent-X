// The capture drives ffmpeg's DirectShow input, which exists only on Windows.
// Off Windows it refuses with the reason before anything is spawned, instead
// of ffmpeg's opaque "Unknown input format: 'dshow'".
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ffmpeg = vi.hoisted(() => ({ run: vi.fn(), log: vi.fn() }));
vi.mock("../ffmpeg-run.js", () => ({ runFfmpeg: ffmpeg.run, runFfmpegForLog: ffmpeg.log }));

const { captureFrame, listVideoDevices, parseVideoDevices } = await import("./camera-tool.js");

// What the bundled ffmpeg 6.1.1 prints on a machine with a camera; ffmpeg 8
// prints the same lines tagged [in#0 @ ...].
const LISTING = String.raw`[dshow @ 0000025067dc14c0] "Logitech BRIO" (video)
[dshow @ 0000025067dc14c0]   Alternative name "@device_pnp_\\?\usb#vid_046d&pid_085e&mi_00#6&2ca04c23&1&0000#{65e8773d-8f56-11d0-a3b9-00a0c9223196}\global"
[dshow @ 0000025067dc14c0] "Microphone (Logitech BRIO)" (audio)
[dshow @ 0000025067dc14c0]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{C55C379B-5734-4FF8-91CF-9B7F5BE6D903}"
[dshow @ 0000025067dc14c0] "Headset (OpenRun by Shokz)" (audio)
[dshow @ 0000025067dc14c0]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{0A07EAF8-61B4-46A1-9A57-9BA47C76EAE0}"
[in#0 @ 0000025067dc1340] Error opening input: Immediate exit requested
Error opening input file dummy.
`;

// ffmpeg 4: no tags, a header above each kind.
const HEADED_LISTING = String.raw`[dshow @ 000001] DirectShow video devices (some may be both video and audio devices)
[dshow @ 000001]  "Logitech BRIO"
[dshow @ 000001]     Alternative name "@device_pnp_\\?\usb#vid_046d&pid_085e\global"
[dshow @ 000001] DirectShow audio devices
[dshow @ 000001]  "Microphone (Logitech BRIO)"
[dshow @ 000001]     Alternative name "@device_cm_{33D9A762}\wave_{C55C379B}"
dummy: Immediate exit requested
`;

const REAL_PLATFORM = process.platform;
const setPlatform = (value: NodeJS.Platform): void => { Object.defineProperty(process, "platform", { value }); };
beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { setPlatform(REAL_PLATFORM); });

describe("camera capture off Windows", () => {
  it.each(["darwin", "linux"] as const)("%s: refuses with the reason, spawning nothing", async (platform) => {
    setPlatform(platform);
    await expect(captureFrame()).rejects.toThrow(new RegExp(`Windows-only.*DirectShow.*this machine is ${platform}`));
    await expect(listVideoDevices()).rejects.toThrow(/Windows-only/);
    expect(ffmpeg.run).not.toHaveBeenCalled();
    expect(ffmpeg.log).not.toHaveBeenCalled();
  });
});

describe("parseVideoDevices", () => {
  it.each([
    ["ffmpeg 6", LISTING],
    ["ffmpeg 8", LISTING.replaceAll("[dshow @", "[in#0 @")],
    ["CRLF output", LISTING.replaceAll("\n", "\r\n")],
    ["ffmpeg 4, under headers", HEADED_LISTING],
  ])("%s: the camera, not its microphone or its alternative name", (_name, listing) => {
    expect(parseVideoDevices(listing)).toEqual(["Logitech BRIO"]);
  });

  it("counts a device that carries both kinds", () => {
    expect(parseVideoDevices(`[dshow @ 0] "Capture Card" (audio, video)\n`)).toEqual(["Capture Card"]);
  });
});

describe("camera capture on Windows", () => {
  beforeEach(() => { setPlatform("win32"); });

  it("captures from the first camera listed when none is named", async () => {
    ffmpeg.log.mockResolvedValue(LISTING);
    ffmpeg.run.mockResolvedValue(Buffer.from("jpeg"));
    const shot = await captureFrame();
    expect(shot).toMatchObject({ deviceName: "Logitech BRIO", image: Buffer.from("jpeg"), format: "jpg" });
    expect(ffmpeg.run.mock.calls[0][0]).toContain("video=Logitech BRIO");
  });

  it("uses a named camera without listing", async () => {
    ffmpeg.run.mockResolvedValue(Buffer.from("jpeg"));
    expect((await captureFrame({ device: "Other Cam" })).deviceName).toBe("Other Cam");
    expect(ffmpeg.log).not.toHaveBeenCalled();
  });

  it("says so when there is no camera", async () => {
    ffmpeg.log.mockResolvedValue(`[dshow @ 0] "Microphone" (audio)\n`);
    await expect(captureFrame()).rejects.toThrow("No video devices found");
    expect(ffmpeg.run).not.toHaveBeenCalled();
  });

  it("an ffmpeg that cannot run is that error, not a missing camera", async () => {
    ffmpeg.log.mockRejectedValue(new Error("ffmpeg spawn error: ENOENT"));
    await expect(captureFrame()).rejects.toThrow(/ENOENT/);
  });

  it("an empty picture is a failure", async () => {
    ffmpeg.run.mockResolvedValue(Buffer.alloc(0));
    await expect(captureFrame({ device: "Cam" })).rejects.toThrow(/no picture/);
  });
});
