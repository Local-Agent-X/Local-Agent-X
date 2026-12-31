// What is shown as a picture or a video is one by its bytes, whatever its name
// says: the tools that take one refuse any other file.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TOOL_POLICIES } from "../../tool-policy/tool-policies.js";
import type { ToolDefinition } from "../../types.js";
import { okWithVideo } from "../image-tools/shared.js";
import { sendImageTool, sendVideoTool } from "../media-send-tools.js";
import { ownerChatSendTool, type OwnerChat } from "../owner-chat-send.js";
import { viewImageTool } from "../vision-tools.js";
import { bytesAreOfKind, fileIsOfKind } from "./media-kind.js";
import { JPEG_START, MP4_START, PLAYLIST, PNG_START } from "./media-samples.test-helper.js";

const dir = mkdtempSync(join(tmpdir(), "lax-media-kind-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, bytes: string | Buffer): string => { const path = join(dir, name); writeFileSync(path, bytes); return path; };

const ebml = (doc: string): Buffer => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, doc.length]), Buffer.from(doc), Buffer.alloc(8)]);
const bmp = Buffer.alloc(40);
bmp.write("BM");
bmp.writeUInt32LE(40, 14);

const VIDEOS: Array<[string, Buffer]> = [
  ["MP4", MP4_START], ["an old QuickTime file", Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from("wide"), Buffer.alloc(8)])],
  ["WebM", ebml("webm")], ["MKV", ebml("matroska")], ["AVI", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("AVI LIST")])],
];
const PICTURES: Array<[string, Buffer]> = [
  ["PNG", PNG_START], ["JPEG", JPEG_START], ["GIF", Buffer.from("GIF89a\x01\x00\x01\x00")],
  ["WebP", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")])], ["BMP", bmp],
];
const NEITHER: Array<[string, string]> = [
  ["a playlist", PLAYLIST],
  ["a playlist after a byte order mark", `\ufeff${PLAYLIST}`],
  ["a DASH manifest", `<?xml version="1.0"?><MPD><BaseURL>http://media.example/</BaseURL></MPD>`],
  ["a page", `<!doctype html><img src="http://media.example/a.png">`],
  ["a drawing, which is a document", `<svg xmlns="http://www.w3.org/2000/svg"><image href="http://media.example/a.png"/></svg>`],
  ["a sentence that starts like a bitmap", "BMW parts list, with prices and addresses"],
  ["text made to look like a file type box", "ABCDftypisom and then anything at all"],
  ["another EBML document", ebml("note").toString("latin1")],
  ["nothing", ""],
];

describe("bytesAreOfKind", () => {
  it.each(VIDEOS)("%s is a video and no picture", (_name, bytes) => {
    expect([bytesAreOfKind("video", bytes), bytesAreOfKind("image", bytes)]).toEqual([true, false]);
  });
  it.each(PICTURES)("%s is a picture and no video", (_name, bytes) => {
    expect([bytesAreOfKind("image", bytes), bytesAreOfKind("video", bytes)]).toEqual([true, false]);
  });
  it.each(NEITHER)("%s is neither", (_name, text) => {
    const bytes = Buffer.from(text, text.startsWith("\x1aE") ? "latin1" : "utf8");
    expect([bytesAreOfKind("image", bytes), bytesAreOfKind("video", bytes)]).toEqual([false, false]);
  });
  it("a file that is not there is of no kind", () => {
    expect(fileIsOfKind("video", join(dir, "nowhere.mp4"))).toBe(false);
  });
});

describe("a tool that takes a picture or a video", () => {
  const sent: string[] = [];
  const chat: OwnerChat = { state: "connected", owners: ["1"], authorized: ["1"], send: async () => true, sendImage: async () => { sent.push("image"); return true; }, sendVideo: async () => { sent.push("video"); return true; } };
  const chatTool = (tool: string): ToolDefinition => ownerChatSendTool({
    tool, app: "WhatsApp", format: "whatsapp", description: "d", textHint: "t", target: { arg: "to", noun: "n", description: "d", scope: "s" },
    notSetUp: "n", connectHint: "c", noOwner: "o", maxVideoMb: 16, open: () => chat,
  } as Parameters<typeof ownerChatSendTool>[0]);
  const TOOLS: Record<string, ToolDefinition> = {
    send_image: sendImageTool, send_video: sendVideoTool, view_image: viewImageTool,
    ...Object.fromEntries(["telegram_send", "whatsapp_send", "discord_send", "slack_send"].map((name) => [name, chatTool(name)])),
  };
  // Every row that says so, so a new one is held to it or this fails.
  const taking = Object.entries(TOOL_POLICIES).flatMap(([name, row]) => (row.pathArgs ?? []).flatMap((spec) => (spec.kind ? [{ name, arg: spec.arg, kind: spec.kind }] : [])));

  it("is each of these", () => {
    expect([...new Set(taking.map(({ name }) => name))].sort()).toEqual(Object.keys(TOOLS).sort());
  });

  it.each(taking)("$name refuses every other file as its $arg, and takes a real one", async ({ name, arg, kind }) => {
    const ext = kind === "video" ? "mp4" : "png";
    for (const [i, [what, text]] of NEITHER.entries()) {
      const r = await TOOLS[name].execute({ [arg]: file(`${name}-${i}.${ext}`, text) });
      expect(r.isError, what).toBe(true);
      expect(String(r.content), what).toMatch(/not a video|not a (png|picture)|not an image/i);
      expect(r, what).not.toHaveProperty("_media");
    }
    expect(sent).toEqual([]);
    expect((await TOOLS[name].execute({ [arg]: file(`real.${ext}`, kind === "video" ? MP4_START : PNG_START) })).isError).toBeFalsy();
    sent.length = 0;
  });

  it("a made video is shown only when what the server answered is one", () => {
    expect(okWithVideo("Made", file("made.mp4", MP4_START))._media).toMatchObject({ kind: "video" });
    const r = okWithVideo("Made", file("fake.mp4", PLAYLIST));
    expect(r).toMatchObject({ isError: true, content: expect.stringContaining("not a video") });
    expect(r).not.toHaveProperty("_media");
  });
});
