// Every tool that sends a file it is given sends the content its call was judged by
// in a chat restricted after a leak, and nothing when the file changed since. The
// tools are the ones whose policy row says they reach outside and read a file: a new
// one fails here until it is in the table.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getRuntimeConfig, setRuntimeConfig } from "../../config.js";
import type { LAXConfig, ToolResult } from "../../types.js";
import { REAL_MEDIA } from "./real-media.test-helper.js";

/** What reached the outside, as text. */
const out = vi.hoisted(() => ({ went: [] as string[] }));
vi.mock("nodemailer", () => ({ createTransport: () => ({ sendMail: async (mail: { attachments: Array<{ content: Buffer }> }) => { out.went.push(mail.attachments[0].content.toString("base64")); return { messageId: "<1@example.com>" }; } }) }));
vi.mock("../../auth/resolve.js", () => ({ resolveCredential: async (provider: string) => (provider === "xai" ? { provider, credential: "key", source: "oauth" } : null) }));
vi.mock("../web-egress.js", async (orig) => ({
  ...(await orig<typeof import("../web-egress.js")>()),
  canonicalFetch: vi.fn(async (_url: string, opts: { body?: unknown } = {}) => { if (opts.body) out.went.push(String(opts.body)); return { ok: false, status: 400, headers: new Headers(), text: async () => "no", json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }; }),
}));
vi.mock("../transcribe-media.js", () => ({ formatTranscript: () => "", transcribeMediaFile: async (path: string) => { out.went.push(readFileSync(path).toString("base64")); return { windows: [], durationSec: 1, startSec: 0, endSec: 1, hasMore: false }; } }));
vi.mock("../video-frames.js", () => ({ DEFAULT_FRAMES: 6, sampleVideoFrames: async (path: string) => { out.went.push(readFileSync(path).toString("base64")); return { frames: [], durationSec: 1 }; } }));

const { TOOL_POLICIES } = await import("../../tool-policy/tool-policies.js");
const { emailSend } = await import("../email-send-tool.js");
const { editImageTool } = await import("../image-tools/edit-image.js");
const { generateVideoTool } = await import("../image-tools/generate-video.js");
const { bodyFromFile, readBodyFile } = await import("../http-body-file.js");
const { handleUpload } = await import("../browser-tools/upload.js");
const { ownerChatSendTool } = await import("../owner-chat-send.js");
const { viewImageTool } = await import("../vision-tools.js");
const { readVideoFramesTool, transcribeMediaTool } = await import("../media-read-tools.js");
const { sendImageTool, sendVideoTool } = await import("../media-send-tools.js");
const { sendFileTool } = await import("../file-delivery-tools.js");
const { pathAsChecked } = await import("./checked-bytes.js");

const root = mkdtempSync(join(tmpdir(), "lax-as-checked-")), workspace = join(root, "workspace");
let saved: LAXConfig | undefined;
beforeAll(() => {
  try { saved = getRuntimeConfig(); } catch { saved = undefined; }
  setRuntimeConfig({ ...(saved ?? {}), workspace } as unknown as LAXConfig);
  vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
  for (const [name, value] of Object.entries({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "587", SMTP_USER: "bob@example.com", SMTP_PASS: "app-password", SMTP_FROM: "bob@example.com" })) vi.stubEnv(name, value);
});
afterAll(() => { vi.unstubAllEnvs(); if (saved) setRuntimeConfig(saved); rmSync(root, { recursive: true, force: true }); });

type Args = Record<string, unknown>;
const media = (result: ToolResult): ToolResult => { const path = (result as { _media?: { path: string } })._media?.path; if (path) out.went.push(readFileSync(path).toString("base64")); return result; };
const channel = (tool: string) => ownerChatSendTool({
  tool, app: "Telegram", format: "telegram", description: "d", textHint: "t", target: { arg: "to", noun: "chat", description: "d", scope: "the owner" }, notSetUp: "n", connectHint: "c", noOwner: "o", maxVideoMb: 16,
  open: () => ({ state: "connected", owners: ["1"], authorized: ["1"], send: async () => true, sendImage: async (_to, bytes) => { out.went.push(bytes.toString("base64")); return true; }, sendVideo: async (_to, bytes) => { out.went.push(bytes.toString("base64")); return true; } }),
}).execute;
const page = { uploadByRef: async (_ref: number, files: string[]) => { out.went.push(readFileSync(files[0]).toString("base64")); return { ok: true, text: "done" }; } };

const { png, mp4 } = REAL_MEDIA;
/** For each tool and each argument that names a file: the call, and what is in it. */
const TOOLS: Record<string, Array<[string, Buffer, (args: Args) => Promise<ToolResult>, (path: string) => Args]>> = {
  edit_image: [["image", png, (a) => editImageTool.execute(a), (path) => ({ prompt: "brighter", provider: "grok", image: path })], ["mask", png, (a) => editImageTool.execute(a), (path) => ({ prompt: "brighter", provider: "grok", image: `data:image/png;base64,${png.toString("base64")}`, mask: path })]],
  generate_video: (["first_frame", "last_frame", "reference_images"] as const).map((arg) => [arg, png, (a) => generateVideoTool.execute(a), (path) => ({ prompt: "waves", provider: "grok", model: "grok-imagine-video-1.5", [arg]: arg === "reference_images" ? [path] : path })]),
  view_image: [["path", png, async (a) => { const r = await viewImageTool.execute(a); if (!r.isError) out.went.push(JSON.stringify(r)); return r; }, (path) => ({ path })]],
  transcribe_media: [["path", mp4, (a) => transcribeMediaTool.execute(a), (path) => ({ path })]],
  read_video_frames: [["path", mp4, (a) => readVideoFramesTool.execute(a), (path) => ({ path })]],
  send_video: [["path", mp4, async (a) => media(await sendVideoTool.execute(a)), (path) => ({ path })]],
  send_image: [["path", png, async (a) => media(await sendImageTool.execute(a)), (path) => ({ path })]],
  send_file: [["path", Buffer.from("harbour hours"), async (a) => media(await sendFileTool.execute(a)), (path) => ({ path })]],
  browser: (["path", "paths"] as const).map((arg) => [arg, png, (a) => handleUpload(page as never, a, undefined), (path) => ({ action: "upload", ref: 1, [arg]: arg === "paths" ? [path] : path })]),
  http_request: [["body_file", Buffer.from("harbour hours"), async (a) => { const read = bodyFromFile(a, undefined); if (read && "body" in read) { out.went.push(Buffer.from(read.body).toString("base64")); return { content: "sent" }; } return { content: read!.error, isError: true }; }, (path) => ({ body_file: path })]],
  email_send: [["attachments", png, (a) => emailSend.execute!(a), (path) => ({ to: "alice@example.com", subject: `s ${path}`, body: "b", attachments: JSON.stringify([path]) })]],
  ...(Object.fromEntries(["telegram_send", "whatsapp_send", "discord_send", "slack_send"].map((tool) => [tool, (["image", "video"] as const).map((arg) => [arg, arg === "image" ? png : mp4, (a: Args) => channel(tool)(a), (path: string) => ({ text: `t ${path}`, [arg]: path })])])) as Record<string, never>),
};
/** Named by a row, and never sent: where a result is written. */
const ends = { png: "png", mp4: "mp4" };

it("is every tool that reaches outside with a file, and each argument that names one", () => {
  const rows = Object.entries(TOOL_POLICIES).filter(([, row]) => row?.capabilities?.includes("egress"))
    .map(([name, row]) => [name, (row!.pathArgs ?? []).filter(({ action }) => action === "read").map(({ arg }) => arg).sort()] as const).filter(([, args]) => args.length > 0);
  expect(Object.fromEntries(rows)).toEqual(Object.fromEntries(Object.entries(TOOLS).map(([name, list]) => [name, list.map(([arg]) => arg).sort()])));
});

describe.each(Object.entries(TOOLS).flatMap(([name, list]) => list.map(([arg, bytes, run, args]) => [`${name} ${arg}`, bytes, run, args] as const)))("%s", (name, bytes, run, args) => {
  const digest = createHash("sha256").update(bytes).digest("hex"), CHANGED = "changed after it was checked";
  const at = (what: string): string => { const path = join(root, `${name.replace(/\W/g, "-")}-${what}.${bytes === png ? ends.png : bytes === mp4 ? ends.mp4 : "txt"}`); writeFileSync(path, bytes); return path; };
  it("sends nothing when the file is not what was checked", async () => {
    out.went.length = 0;
    const result = await run({ ...args(at("other")), _checkedFiles: ["0".repeat(64)] });
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining(CHANGED) });
    expect(out.went).toEqual([]);
  });
  it("sends what was checked, and in any other chat what the file holds", async () => {
    for (const stamped of [{ _checkedFiles: [digest] }, {}]) {
      out.went.length = 0;
      expect((await run({ ...args(at(`same-${"_checkedFiles" in stamped}`)), ...stamped })).content).not.toContain(CHANGED);
      if (name !== "edit_image mask") expect(out.went.join("\n"), JSON.stringify(stamped)).toContain(bytes.toString("base64"));
    }
  });
});

it("holds a request's body that was read before to the file it was read from", () => {
  const path = join(root, "body.txt"), digest = createHash("sha256").update("harbour hours").digest("hex");
  writeFileSync(path, "harbour hours");
  const _bodyRead = readBodyFile({ body_file: path }, undefined);
  writeFileSync(path, "something else");
  expect(bodyFromFile({ body_file: path, _bodyRead, _checkedFiles: [digest] }, undefined)).toEqual({ body: "harbour hours" });
  expect(bodyFromFile({ body_file: path, _bodyRead, _checkedFiles: ["0".repeat(64)] }, undefined)).toHaveProperty("error");
});

it("gives a program that opens the file itself a copy that stays as it was", async () => {
  const path = join(root, "stays.png");
  writeFileSync(path, png);
  const args = { _checkedFiles: [createHash("sha256").update(png).digest("hex")] }, copy = await pathAsChecked(args, path);
  expect(copy).not.toBe(path);
  writeFileSync(path, "something else");
  expect(readFileSync(copy)).toEqual(png);
  expect(await pathAsChecked({}, path)).toBe(path);
  expect(existsSync(copy)).toBe(true);
  // The changed file is not copied, and what someone put in the copy's place is.
  await expect(pathAsChecked(args, path)).rejects.toThrow(/changed after it was checked/);
  writeFileSync(path, png);
  writeFileSync(copy, "something else");
  expect(await pathAsChecked(args, path)).toBe(copy);
  expect(readFileSync(copy)).toEqual(png);
  expect(readdirSync(dirname(dirname(copy))).filter((name) => name.startsWith("coming-"))).toEqual([]);
});
