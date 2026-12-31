// What is shown as a picture or a video is one by its bytes, whatever its name
// says: the tools that take one refuse any other file.
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { TOOL_POLICIES } from "../../tool-policy/tool-policies.js";
import type { ToolDefinition } from "../../types.js";
import { okWithVideo } from "../image-tools/shared.js";
import { sendImageTool, sendVideoTool } from "../media-send-tools.js";
import { ownerChatSendTool, type OwnerChat } from "../owner-chat-send.js";
import { viewImageTool } from "../vision-tools.js";
import { bytesAreOfKind, fileIsOfKind, isPlaylistFile } from "./media-kind.js";
import { JPEG_START, MP4_START, PLAYLIST, PNG_START } from "./media-samples.test-helper.js";

const dir = mkdtempSync(join(tmpdir(), "lax-media-kind-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, bytes: string | Buffer): string => { const path = join(dir, name); writeFileSync(path, bytes); return path; };

const ebml = (doc: string): Buffer => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, doc.length]), Buffer.from(doc), Buffer.alloc(8)]);
const bmp = Buffer.alloc(40);
bmp.write("BM");
bmp.writeUInt32LE(40, 14);

const box = (size: number, type: string): Buffer => Buffer.concat([Buffer.from([0, 0, size >> 8, size & 0xff]), Buffer.from(type), Buffer.alloc(16)]);
const transportStream = Buffer.alloc(3 * 188 + 1);
for (const at of [0, 188, 376]) transportStream[at] = 0x47;

const VIDEOS: Array<[string, Buffer]> = [
  ["a stream's segment", box(24, "styp")], ["a segment that opens with its fragment", box(16, "moof")], ["a segment that opens with its index", box(44, "sidx")],
  ["a QuickTime file that opens with free space", box(8, "free")], ["a transport stream", transportStream],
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
  ["text made to look like a segment", "ABCDstypmsdh and then anything at all"],
  ["text made to look like a fragment", "ABCDmoof and then anything at all, as long as it likes"],
  ["text that opens with the letter a transport stream does", `G${"o".repeat(600)}`],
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

describe("isPlaylistFile", () => {
  const isPlaylist = (path: string): boolean => { const fd = openSync(path, "r"); try { return isPlaylistFile(fd); } finally { closeSync(fd); } };
  const LONG = " ".repeat(5000), utf16 = (text: string): Buffer => Buffer.from(text, "utf16le");
  it.each<[string, string | Buffer]>([
    ["HLS", PLAYLIST], ["HLS in other letters", "#extm3u\n"], ["HLS after blank lines and a byte order mark", `\ufeff\r\n \t\n${PLAYLIST}`],
    ["HLS after more blanks than the first bytes hold", LONG + PLAYLIST],
    ["HLS in UTF-16", utf16(PLAYLIST)], ["HLS in UTF-16 with its mark", utf16(`\ufeff${PLAYLIST}`)], ["HLS in big-endian UTF-16", utf16(`\ufeff${PLAYLIST}`).swap16()],
    ["DASH", "<MPD/>"], ["DASH under a prefix", `<?xml version="1.0"?><!DOCTYPE MPD [<!ENTITY a "b">]><!-- <svg> --><d:MPD xmlns:d="x">`],
    ["DASH after a long comment", `<!--${LONG}--><MPD>`],
    ["SMIL", "<smil><body/></smil>"], ["Smooth Streaming", "<SmoothStreamingMedia MajorVersion='2'>"], ["ASX", "<ASX version='3'>"], ["XSPF", "<playlist version='1'>"],
    ["a QuickTime link", `<?xml version="1.0"?><?quicktime type="application/x-quicktime-media-link"?><embed src="http://media.example/a"/>`],
    ["PLS", "[playlist]\nFile1=http://media.example/a"], ["old ASX", "[Reference]\nRef1=http://media.example/a"],
    ["RTSP text", "RTSPtextRTSP://media.example/a"], ["SMIL text", "SMILtext<smil>"], ["a session description", "v=0\r\no=- 1 1 IN IP4 media.example\r\n"],
    ["only blanks, as far as it is looked at", " ".repeat(70_000) + PLAYLIST],
  ])("%s is one", (_name, bytes) => { expect(isPlaylist(file("list.txt", bytes))).toBe(true); });

  it.each<[string, string | Buffer]>([
    ["nothing", ""], ["blanks", " \n"], ["a note about them", "The first line is #EXTM3U"],
    ["a page", "<!doctype html><html><body><MPD></body></html>"], ["a drawing", `<?xml version="1.0"?><!-- <MPD> --><svg><MPD/></svg>`],
    ["an unfinished comment", "<!-- MPD"], ["XML that starts alike", "<playlists/>"], ["settings", "[playlists]\na=1"], ["v=0 alone", "v=0\nx=1"],
    ["zeros", Buffer.alloc(80_000)], ["a video", MP4_START], ["a picture", PNG_START],
  ])("%s is none", (_name, bytes) => { expect(isPlaylist(file("list.txt", bytes))).toBe(false); });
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
