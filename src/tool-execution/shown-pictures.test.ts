// The pictures a tool shows the model are kept for the reader (the owner,
// 2026-12-30: "when the agent takes screen shots we see a small picture in
// chat that we can click on and make big"). The copy kept is the one the model
// saw; its name reaches the chat on the live event and on the saved row, and
// the model's own text is unchanged.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { uploadsDir } from "../config.js";
import { SecurityLayer } from "../security/index.js";
import type { ServerEvent, ToolDefinition, ToolResult } from "../types.js";
import { executeToolCalls } from "./execute-tool.js";
import { MAX_SHOWN_PICTURES, SHOWN_PICTURE_NAME, keepShownPictures } from "./shown-pictures.js";
import { withStubTools } from "./stub-tool-policy.test-helper.js";
import { toolMessage, toolMessageMetadata } from "./tool-message-carry.js";

const b64 = (text: string) => Buffer.from(text).toString("base64");
const picture = (text: string, mime = "image/png") => ({ mime, b64: b64(text), path: "/shots/a.png", question: "what is on it?" });

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-shown-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("keeping what a result showed the model", () => {
  it("saves the one picture under a name the chat may draw, holding the bytes the model saw", async () => {
    const [name] = await keepShownPictures({ content: "", _image: picture("first look") }, dir);
    expect(name).toMatch(SHOWN_PICTURE_NAME);
    expect(readFileSync(join(dir, name), "utf8")).toBe("first look");
  });

  it("keeps the picture as it was seen when its file is written over afterwards", async () => {
    // A screenshot path is reused by the next capture: the chat must not show the newer one.
    const [before] = await keepShownPictures({ content: "", _image: picture("before the fix") }, dir);
    const [after] = await keepShownPictures({ content: "", _image: picture("after the fix") }, dir);
    expect(before).not.toBe(after);
    expect(readFileSync(join(dir, before), "utf8")).toBe("before the fix");
  });

  it("keeps one copy of a picture looked at twice", async () => {
    const first = await keepShownPictures({ content: "", _image: picture("same") }, dir);
    const second = await keepShownPictures({ content: "", _image: picture("same") }, dir);
    expect(second).toEqual(first);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("keeps every frame of a set, in the order shown, up to the cap", async () => {
    const frames = Array.from({ length: MAX_SHOWN_PICTURES + 3 }, (_, i) => picture(`frame ${i}`, "image/jpeg"));
    const names = await keepShownPictures({ content: "frames", _images: frames }, dir);
    expect(names).toHaveLength(MAX_SHOWN_PICTURES);
    expect(names.map((n) => readFileSync(join(dir, n), "utf8"))).toEqual(frames.slice(0, MAX_SHOWN_PICTURES).map((_, i) => `frame ${i}`));
    expect(names.every((n) => n.endsWith(".jpg"))).toBe(true);
  });

  it("keeps no second copy of a picture the chat already shows whole", async () => {
    const made: ToolResult = { content: "Saved", _image: picture("generated"), _media: { kind: "image", path: "/w/images/x.png", mime: "image/png" } };
    expect(await keepShownPictures(made, dir)).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("leaves out what the chat cannot draw as a picture, and a result that showed none", async () => {
    expect(await keepShownPictures({ content: "", _image: picture("<svg/>", "image/svg+xml") }, dir)).toEqual([]);
    expect(await keepShownPictures({ content: "", _image: { ...picture("x"), b64: "" } }, dir)).toEqual([]);
    expect(await keepShownPictures({ content: "plain text" }, dir)).toEqual([]);
  });

  it("leaves a picture out when it cannot be saved, without failing the call", async () => {
    const notAFolder = join(dir, "taken");
    writeFileSync(notAFolder, "a file where the folder should be");
    expect(await keepShownPictures({ content: "", _image: picture("unsaved") }, notAFolder)).toEqual([]);
  });
});

describe("the name's shape", () => {
  it("is the one the chat checks before it draws a picture", () => {
    // The page cannot import this module: the two spell the same pattern, and this holds them together.
    const page = readFileSync(join(import.meta.dirname, "../../public/js/chat-tool-cards.js"), "utf8");
    expect(page).toContain(`var SHOWN_PICTURE_NAME = ${String(SHOWN_PICTURE_NAME)};`);
  });
});

describe("the names on the tool message", () => {
  it("ride the carry as metadata.pictures and never change the text the model reads", () => {
    const bare: ToolResult = { content: "", _image: picture("seen") };
    const named: ToolResult = { ...bare, _shown: ["shown-0123456789abcdef0123456789abcdef.png"] };
    const message = toolMessage("c1", named);
    expect(toolMessageMetadata(message)).toEqual({ pictures: ["shown-0123456789abcdef0123456789abcdef.png"] });
    expect(message.content).toBe(toolMessage("c1", bare).content);
  });

  it("sit beside the result's own metadata and the screen it shows", () => {
    const result: ToolResult = {
      content: "Screenshot 1280x720", metadata: { duration_ms: 12 },
      _image: { ...picture("screen"), screen: { id: "monitor-1" } },
      _shown: ["shown-0123456789abcdef0123456789abcdef.jpg"],
    };
    expect(toolMessageMetadata(toolMessage("c1", result))).toEqual({
      duration_ms: 12, screen: { id: "monitor-1" }, pictures: ["shown-0123456789abcdef0123456789abcdef.jpg"],
    });
  });

  it("are absent from a result that showed nothing", () => {
    expect(toolMessageMetadata(toolMessage("c1", { content: "ok" }))).toBeUndefined();
  });
});

describe("a look tool run through the pipeline", () => {
  const look: ToolDefinition = {
    name: "look_stub", description: "shows a picture", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: "", _image: picture("through the pipeline") }),
  } as unknown as ToolDefinition;

  it("names the kept picture on the tool_end event and on the saved carry, the same name on both", async () => {
    const events: ServerEvent[] = [];
    const toolMap = new Map([[look.name, look]]);
    const msgs = await executeToolCalls(
      [{ id: "c1", name: look.name, arguments: "{}" }],
      toolMap, new SecurityLayer(dir), withStubTools(toolMap.keys()), undefined, undefined, undefined,
      "sess-shown", (e) => events.push(e), undefined, [], undefined, undefined, "local",
    );
    const end = events.find((e): e is Extract<ServerEvent, { type: "tool_end" }> => e.type === "tool_end");
    const live = end?.metadata?.pictures as string[] | undefined;
    expect(live).toHaveLength(1);
    expect(live![0]).toMatch(SHOWN_PICTURE_NAME);
    const saved = toolMessageMetadata(msgs.find((m) => m.role === "tool")!)?.pictures;
    expect(saved).toEqual(live);
    expect(readFileSync(join(uploadsDir(), live![0]), "utf8")).toBe("through the pipeline");
    // The model still gets the picture itself, and its text says nothing of the copy.
    expect(msgs.some((m) => m.role === "user" && Array.isArray(m.content))).toBe(true);
    expect(String(msgs.find((m) => m.role === "tool")!.content)).not.toContain("shown-");
    expect(existsSync(join(uploadsDir(), live![0]))).toBe(true);
  });
});
