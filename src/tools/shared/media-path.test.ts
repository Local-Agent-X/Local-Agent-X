// A media tool finds a file in more folders than the path it was given names.
// The checks that read the file ask fileOpened, which goes by the tool's policy
// row: here every row says what its tool does.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fg from "fast-glob";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getLaxDir } from "../../lax-data-dir.js";
import { egressPayload } from "../../tool-execution/egress-payload.js";
import { TOOL_POLICIES } from "../../tool-policy/tool-policies.js";
import { resolveAgentPath } from "../../workspace/paths.js";
import { fileOpened, resolveLocalImagePath, resolveMediaPath } from "./media-path.js";

const uploads = join(getLaxDir(), "uploads"), NAME = "zz-media-path.png";
beforeAll(() => { mkdirSync(uploads, { recursive: true }); writeFileSync(join(uploads, NAME), "x"); });
afterAll(() => { rmSync(join(uploads, NAME), { force: true }); });

const rowsThat = (opens: "media" | "image"): string[] =>
  Object.entries(TOOL_POLICIES).flatMap(([name, row]) => (row.pathArgs ?? []).filter((spec) => spec.opens === opens).map((spec) => `${name}.${spec.arg}`)).sort();
/** The tool files that call `resolver`; its own module aside. */
const callersOf = async (resolver: string): Promise<string[]> =>
  (await fg("src/**/*.ts", { ignore: ["**/*.test.ts", "src/tools/shared/media-path.ts"] })).filter((path) => readFileSync(path, "utf8").includes(`${resolver}(`)).sort();

describe("what a row says its tool opens", () => {
  it("is resolveMediaPath for the tools that use it, and no other", async () => {
    expect(rowsThat("media")).toEqual([
      "discord_send.image", "discord_send.video", "read_video_frames.path", "send_file.path", "send_image.path", "send_video.path",
      "slack_send.image", "slack_send.video", "telegram_send.image", "telegram_send.video", "transcribe_media.path", "whatsapp_send.image", "whatsapp_send.video",
    ]);
    // A new file here holds a tool whose row must say `opens: "media"`: add both.
    expect(await callersOf("resolveMediaPath")).toEqual(["src/tools/file-delivery-tools.ts", "src/tools/media-read-tools.ts", "src/tools/media-send-tools.ts", "src/tools/owner-chat-send.ts"]);
  });

  it("is resolveLocalImagePath for the tools that use it, and no other", async () => {
    expect(rowsThat("image")).toEqual(["edit_image.image", "edit_image.mask", "generate_video.first_frame", "generate_video.last_frame", "generate_video.reference_images"]);
    expect(await callersOf("resolveLocalImagePath")).toEqual(["src/tools/image-tools/edit-image.ts", "src/tools/image-tools/xai-video-inputs.ts"]);
  });
});

describe("fileOpened", () => {
  it.each([NAME, `no/such/folder/${NAME}`, `https://files.example/${NAME}`])("answers as the media tools' own resolver: %s", (raw) => {
    expect(fileOpened({ opens: "media" }, raw, "s")).toBe(join(uploads, NAME));
    expect(fileOpened({ opens: "media" }, raw, "s")).toBe(resolveMediaPath(raw, "s"));
  });

  it("answers as the picture tools' own resolver, and no file for an address", () => {
    for (const raw of [NAME, ` ${NAME} `, `workspace/uploads/${NAME}`]) expect(fileOpened({ opens: "image" }, raw, "s"), raw).toBe(resolveLocalImagePath(raw, "s"));
    for (const raw of [`https://files.example/${NAME}`, "data:image/png;base64,AA=="]) expect(fileOpened({ opens: "image" }, raw, "s"), raw).toBeNull();
  });

  it("answers the plain path for any other tool, and for a name that is nowhere", () => {
    expect(fileOpened({}, NAME, "s")).toBe(resolveAgentPath(NAME, "s"));
    for (const opens of ["media", "image"] as const) expect(fileOpened({ opens }, "zz-nowhere.png", "s")).toBe(resolveAgentPath("zz-nowhere.png", "s"));
  });

  it("is what every check of what a call carries is given", () => {
    expect(egressPayload("send_file", { path: NAME }, "s").attachmentPaths).toEqual([join(uploads, NAME)]);
    expect(egressPayload("generate_video", { prompt: "p", reference_images: [NAME, "https://files.example/a.png"] }, "s").attachmentPaths).toEqual([join(uploads, NAME)]);
    expect(egressPayload("view_image", { path: NAME }, "s").attachmentPaths).toEqual([resolveAgentPath(NAME, "s")]);
  });
});
