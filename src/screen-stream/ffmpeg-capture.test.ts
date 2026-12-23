// Capture arg-builder tests: the gdigrab (Windows) and avfoundation (macOS)
// input devices differ; the VP8/RTP encode tail is shared. Runtime capture
// (ffmpeg spawn, device discovery, macOS Screen Recording permission) is
// verified on-device, not here.

import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { describe, it, expect } from "vitest";
import { ffmpegBin } from "../ffmpeg-bin.js";
import { buildFfmpegArgs, buildLinuxFfmpegArgs, buildMacFfmpegArgs, captureEndedMessage, noLinuxScreenReason, startCapture } from "./ffmpeg-capture.js";

describe("buildFfmpegArgs (Windows gdigrab)", () => {
  it("captures the target region and packetizes VP8/RTP", () => {
    const args = buildFfmpegArgs({ x: 10, y: 20, width: 1920, height: 1080 }, 15, 5004, 2000);
    const line = args.join(" ");
    expect(args).toContain("gdigrab");
    expect(args).toContain("desktop");
    expect(line).toContain("-video_size 1920x1080");
    expect(line).toContain("rtp://127.0.0.1:5004");
    expect(args).toContain("libvpx");
  });
});

describe("the shared VP8 encode tail (tuned for a link that may be cellular)", () => {
  const args = buildFfmpegArgs({ x: 0, y: 0, width: 3840, height: 2160 }, 15, 5004, 700);
  const value = (flag: string) => args[args.indexOf(flag) + 1];

  it("caps the width the phone gets, keeping even dimensions", () => {
    expect(value("-vf")).toBe("scale='trunc(min(1280,iw)/2)*2':-2");
  });

  it("encodes at the requested bitrate with a hard cap and a half-second buffer", () => {
    expect(value("-b:v")).toBe("700k");
    expect(value("-maxrate")).toBe("700k");
    expect(value("-bufsize")).toBe("350k");
  });

  it("sends each frame at once, with bounded keyframes every two seconds", () => {
    expect(value("-lag-in-frames")).toBe("0");
    expect(value("-g")).toBe("30");
    expect(value("-max-intra-rate")).toBe("300");
    expect(value("-error-resilient")).toBe("default");
  });
});

describe("buildMacFfmpegArgs (macOS avfoundation)", () => {
  it("captures the avfoundation screen device, not gdigrab", () => {
    const args = buildMacFfmpegArgs("3", 15, 5004, 2000);
    const line = args.join(" ");
    expect(args).toContain("avfoundation");
    expect(args).not.toContain("gdigrab");
    expect(args).toContain("3:none");
    // output -r sets the rate (avfoundation input framerate is unreliable)
    expect(line).toContain("-r 15");
    expect(line).toContain("rtp://127.0.0.1:5004");
    expect(args).toContain("libvpx");
  });

  it("pins the input to the device-native uyvy422, converting to yuv420p for the encoder", () => {
    const args = buildMacFfmpegArgs("3", 15, 5004, 2000);
    // avfoundation rejects yuv420p as an INPUT format. With no explicit input
    // pixel format, ffmpeg negotiates yuv420p straight from the device, which
    // rejects it and the capture dies (frozen live view). Pin the device's native
    // uyvy422 IN (before -i); the encode tail converts to yuv420p OUT for libvpx.
    expect(args[args.indexOf("-pixel_format") + 1]).toBe("uyvy422");
    expect(args.indexOf("-pixel_format")).toBeLessThan(args.indexOf("-i"));
    expect(args.join(" ")).toContain("-pix_fmt yuv420p"); // encoder side, kept
  });
});

describe("Linux", () => {
  it("captures the X screen at the stream's rate, not gdigrab", () => {
    const args = buildLinuxFfmpegArgs({ x: 0, y: 0, width: 1280, height: 900 }, 15, 5004, 700);
    const line = args.join(" ");
    expect(line).toContain("-f x11grab -framerate 15 -video_size 1280x900 -i ");
    expect(args[args.indexOf("-i") + 1]).toMatch(/\+0,0$/);
    expect(args).not.toContain("gdigrab");
    expect(line).toContain("-c:v libvpx");
    expect(line).toContain("rtp://127.0.0.1:5004");
  });

  it("says why when there is no screen it can capture", () => {
    expect(noLinuxScreenReason({})).toMatch(/without a screen/);
    expect(noLinuxScreenReason({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" })).toMatch(/Wayland/);
    expect(noLinuxScreenReason({ DISPLAY: ":77" })).toBeNull();
  });
});

describe("packets that fit the internet", () => {
  const target = { x: 0, y: 0, width: 1280, height: 888 };
  const outputs: Array<[string, string[]]> = [
    ["Windows", buildFfmpegArgs(target, 15, 5004, 400)],
    ["macOS", buildMacFfmpegArgs("1", 15, 5004, 400)],
    ["Linux", buildLinuxFfmpegArgs(target, 15, 5004, 400)],
  ];
  it.each(outputs)("%s asks ffmpeg for packets of at most 1200 bytes", (_os, args) => {
    expect(args.at(-1)).toBe("rtp://127.0.0.1:5004?pkt_size=1200");
  });

  // ffmpeg's own limit makes 1510-byte IP packets once encrypted; no keyframe arrived
  // whole over the internet and the phone stayed black.
  it("ffmpeg keeps every packet of a keyframe within it", async () => {
    const sock = createSocket("udp4");
    const sizes: number[] = [];
    sock.on("message", (m) => sizes.push(m.length));
    const port = await new Promise<number>((resolve) => sock.bind(0, "127.0.0.1", () => resolve(sock.address().port)));
    const tail = buildLinuxFfmpegArgs(target, 15, port, 2000);
    const args = ["-f", "lavfi", "-i", "testsrc2=s=1280x888:r=15", "-frames:v", "5", ...tail.slice(tail.indexOf("-vf"))];
    const code = await new Promise((resolve, reject) => {
      spawn(ffmpegBin(), args, { windowsHide: true, stdio: "ignore" }).on("error", reject).on("exit", resolve);
    });
    await expect.poll(() => sizes.length).toBeGreaterThan(5);
    sock.close();
    expect(code).toBe(0);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1200);
    expect(Math.max(...sizes)).toBeGreaterThan(1000);
  }, 30_000);
});

describe("a capture that ends by itself", () => {
  it("is always explained, a kill by the system included", () => {
    expect(captureEndedMessage(null, "SIGKILL")).toMatch(/stopped by the system \(ffmpeg SIGKILL\).*out of memory/);
    expect(captureEndedMessage(1, null)).toMatch(/ffmpeg exit 1/);
    expect(captureEndedMessage(0, null)).toMatch(/ended unexpectedly/);
  });
});

describe("startCapture device mutex", () => {
  // The screen-capture device is a single OS resource; a second concurrent
  // capture is refused instead of starving both into black frames. Stopping each
  // handle before its async UDP bind callback fires skips the real ffmpeg launch.
  it("refuses a second concurrent capture and re-allows after release", async () => {
    const noop = (): void => {};
    const e1: string[] = [];
    const h1 = startCapture({ rtpPort: 45123 }, noop, (m) => e1.push(m));

    const e2: string[] = [];
    const h2 = startCapture({ rtpPort: 45124 }, noop, (m) => e2.push(m));
    await Promise.resolve(); // flush the deferred refusal
    expect(e2[0]).toMatch(/already being streamed/i);
    h2.stop();

    h1.stop(); // releases the device

    const e3: string[] = [];
    const h3 = startCapture({ rtpPort: 45125 }, noop, (m) => e3.push(m));
    await Promise.resolve();
    expect(e3.some((m) => /already being streamed/i.test(m))).toBe(false);
    h3.stop();
  });
});
