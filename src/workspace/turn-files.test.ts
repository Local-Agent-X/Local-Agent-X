// A video the agent sent shows on the phone, not one its reply happened to name.
//
// Live 2026-12-10: send_video sent a clip three times; the phone drew none of
// them (send_video is not one of the tools whose result it plays), and the one
// player it did draw was winner.mp4, a video the reply named. The turn's file
// list now carries each picture and video a tool sent, first.
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INLINE_MEDIA_TOOLS, turnFiles } from "./named-files.js";
import { deliveredMediaOf } from "../chat-ws/reconnect-op.js";
import { MP4_START, PLAYLIST, PNG_START } from "../tools/shared/media-samples.test-helper.js";

const base = mkdtempSync(join(tmpdir(), "lax-turn-files-"));
const workspace = join(base, "workspace");
for (const file of ["videos/19ec8e0f-ltx_movie_test.mp4", "videos/winner.mp4", "videos/grok_1.mp4", "images/shot.png"]) {
  mkdirSync(join(workspace, file, ".."), { recursive: true });
  writeFileSync(join(workspace, file), file.endsWith(".mp4") ? MP4_START : PNG_START);
}
afterAll(() => rmSync(base, { recursive: true, force: true }));

const files = (reply: string, delivered: Parameters<typeof turnFiles>[1]) =>
  turnFiles(reply, delivered, { workspace, reachesOutside: () => false });

describe("the files a turn shows", () => {
  it("lists the video a tool sent first, before a video the reply names", () => {
    const reply = "Here it is. The other one was `workspace/videos/winner.mp4`.";
    expect(files(reply, [{ tool: "send_video", kind: "video", name: "19ec8e0f-ltx_movie_test.mp4" }])).toEqual([
      { path: "/files/videos/19ec8e0f-ltx_movie_test.mp4", name: "19ec8e0f-ltx_movie_test.mp4", kind: "video" },
      { path: "/files/videos/winner.mp4", name: "winner.mp4", kind: "video" },
    ]);
  });

  it("shows a sent picture too, and a file sent and named only once", () => {
    const reply = "Sent `workspace/images/shot.png`.";
    expect(files(reply, [{ tool: "send_image", kind: "image", name: "shot.png" }]).map((f) => f.path)).toEqual(["/files/images/shot.png"]);
  });

  it("leaves out what a device already plays from the result, a file that is gone, a document and a name with a path in it", () => {
    expect(files("", [
      { tool: "generate_video", kind: "video", name: "grok_1.mp4" },
      { tool: "send_video", kind: "video", name: "deleted.mp4" },
      { tool: "send_file", kind: "file", name: "report.pdf" },
      { tool: "send_video", kind: "video", name: "../winner.mp4" },
    ])).toEqual([]);
  });

  it("lists as a video or a picture only what is one by its bytes", () => {
    for (const name of ["videos/list.mp4", "clips/tour.webm", "images/list.png"]) {
      mkdirSync(join(workspace, name, ".."), { recursive: true });
      writeFileSync(join(workspace, name), PLAYLIST);
    }
    expect(files("`workspace/clips/tour.webm` and `workspace/images/list.png`", [
      { tool: "send_video", kind: "video", name: "list.mp4" },
      { tool: "send_image", kind: "image", name: "list.png" },
    ])).toEqual([
      { path: "/files/clips/tour.webm", name: "tour.webm", kind: "file" },
      { path: "/files/images/list.png", name: "list.png", kind: "file" },
    ]);
    const outside = join(base, "outside.mp4");
    writeFileSync(outside, PLAYLIST);
    expect(turnFiles(`\`${outside}\``, [], { workspace, reachesOutside: () => true })[0]?.kind).toBe("file");
  });

  it("skips exactly the tools the desktop chat previews itself", () => {
    const desktop = readFileSync(join(process.cwd(), "public/js/chat-tool-cards.js"), "utf-8");
    const listed = /const MEDIA_PREVIEW_TOOLS = new Set\(\[([^\]]*)\]\)/.exec(desktop)?.[1] ?? "";
    expect([...listed.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual([...INLINE_MEDIA_TOOLS].sort());
    // and the desktop shows any other tool's sent picture or video from its carry
    expect(desktop).toMatch(/if \(!MEDIA_PREVIEW_TOOLS\.has\(toolName\) && !sent\) return;/);
  });
});

describe("a phone reconnecting mid-turn", () => {
  it("reads what the op's tools sent off its rows, named by the call that sent it", () => {
    const rows = [
      { role: "assistant", content: { text: "", toolCalls: [{ id: "c1", name: "send_video", arguments: "{}" }] } },
      { role: "tool", content: { toolCallId: "c1", result: { text: "Sending video", media: { kind: "video", path: "C:\\Users\\p\\workspace\\videos\\19ec8e0f-ltx_movie_test.mp4", mime: "video/mp4" } } } },
      { role: "tool", content: { toolCallId: "c2", result: "plain text" } },
    ];
    expect(deliveredMediaOf(rows)).toEqual([{ tool: "send_video", kind: "video", name: "19ec8e0f-ltx_movie_test.mp4" }]);
  });
});
