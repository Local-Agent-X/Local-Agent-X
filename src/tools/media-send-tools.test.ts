// send_video enforces the channel's own cap (the bridge refuses a WhatsApp
// video over 16MB; bridge-media-forward.ts), read off the trusted session
// stamp — the description used to promise 16MB while the tool let 50MB through.
import { afterAll, describe, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { workspacePath } from "../config.js";
import { mediaRefOf } from "../tool-execution/tool-message-carry.js";
import { buildMessagingSessionId } from "../session/channel-registry.js";
import { sendImageTool, sendVideoTool } from "./media-send-tools.js";
import { MP4_START, PLAYLIST, PNG_START } from "./shared/media-samples.test-helper.js";

const dir = mkdtempSync(join(tmpdir(), "lax-send-video-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A video whose stat size is `mb` without writing the bytes. */
function video(name: string, mb: number): string {
  const p = join(dir, name);
  writeFileSync(p, MP4_START);
  truncateSync(p, mb * 1048576);
  return p;
}

describe("send_video per-channel size cap", () => {
  it("refuses a 20MB video on WhatsApp (16MB) and names the channel", async () => {
    const r = await sendVideoTool.execute({ path: video("wa.mp4", 20), _sessionId: buildMessagingSessionId("whatsapp", "15550001111") });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/over the 16MB whatsapp limit/);
  });

  it("sends the same 20MB video on Telegram (50MB)", async () => {
    const r = await sendVideoTool.execute({ path: video("tg.mp4", 20), _sessionId: buildMessagingSessionId("telegram", "424242") });
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/Sending video/);
  });

  it("refuses over 50MB on any channel", async () => {
    const r = await sendVideoTool.execute({ path: video("big.mp4", 51) });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/over the 50MB messaging limit/);
  });
});

// Live 2026-12-10: a clip in ComfyUI/output/video/ was "sent" and the phone's
// chat showed an empty player: the chat loads a media result by its name under
// /videos/ (tool-message-carry.ts mediaRefOf), which serves workspace/videos/.
describe("send_video / send_image put the file where the chat plays it", () => {
  it("copies a video from elsewhere into workspace/videos and leads with its /videos/ link", async () => {
    const src = join(dir, "ltx movie.mp4");
    writeFileSync(src, MP4_START);
    const r = await sendVideoTool.execute({ path: src });
    expect(r.isError).toBeFalsy();
    const media = r._media!;
    expect(dirname(media.path).toLowerCase()).toBe(workspacePath("videos").toLowerCase());
    expect(readFileSync(media.path)).toEqual(MP4_START);
    const ref = mediaRefOf(media)!;
    expect(ref.name).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(String(r.content)).toContain(`Sending video to the user: /videos/${ref.name} `);
  });

  it("puts the very bytes it checked there, whatever already has the copy's name", async () => {
    for (const [tool, folder, bytes] of [[sendVideoTool, "videos", MP4_START], [sendImageTool, "images", PNG_START]] as const) {
      const src = join(dir, folder === "videos" ? "real clip.mp4" : "real shot.png");
      writeFileSync(src, bytes);
      const copy = (await tool.execute({ path: src }))._media!.path;
      const other = join(dir, `other-${folder}`);
      const plant = [() => writeFileSync(copy, PLAYLIST), () => writeFileSync(copy, Buffer.alloc(bytes.length)), () => { writeFileSync(other, PLAYLIST); rmSync(copy); linkSync(other, copy); }];
      for (const put of plant) {
        put();
        const again = await tool.execute({ path: src });
        expect(again.isError).toBeFalsy();
        expect(readFileSync(again._media!.path)).toEqual(bytes);
      }
      // A file the name was only a second name of keeps its own contents.
      expect(readFileSync(other, "utf-8")).toBe(PLAYLIST);
    }
  });

  it("uses a video already in workspace/videos as it is", async () => {
    mkdirSync(workspacePath("videos"), { recursive: true });
    const inPlace = workspacePath("videos", "clip_1.mp4");
    writeFileSync(inPlace, MP4_START);
    const r = await sendVideoTool.execute({ path: inPlace });
    expect(r._media!.path).toBe(inPlace);
    expect(String(r.content)).toContain("/videos/clip_1.mp4");
  });

  it("does the same for an image, under /images/", async () => {
    const src = join(dir, "shot.png");
    writeFileSync(src, PNG_START);
    const r = await sendImageTool.execute({ path: src });
    expect(r.isError).toBeFalsy();
    expect(dirname(r._media!.path).toLowerCase()).toBe(workspacePath("images").toLowerCase());
    expect(String(r.content)).toContain(`/images/${mediaRefOf(r._media)!.name}`);
  });
});
