// generate_video on xAI Grok Imagine: what each call sends, what the result
// says came back, and what happens when xAI says no. A call with none of the
// newer options sends what it always did; an exact first frame is never
// swapped for a guessed image; xAI's refusal is the result, never a retry on
// another model, resolution or backend; and an API key is still not used while
// paid keys are off. Credentials, settings, the network and ffmpeg are mocked;
// the local CogVideoX server points at a closed port.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRuntimeConfig, setRuntimeConfig } from "../../config.js";
import type { LAXConfig, ToolResult } from "../../types.js";
import type { CredentialSource } from "../../auth/auth-provider.js";

const PNG = Buffer.from("89504E470D0A1A0A0000000D49484452", "hex");
const PNG_DATA_URL = `data:image/png;base64,${PNG.toString("base64")}`;
const SUBMIT = "https://api.x.ai/v1/videos/generations";
const POLL = "https://api.x.ai/v1/videos/r1";
const CLIP = "https://vidgen.x.ai/xai-video-r1.mp4";
const CLOSED = "http://127.0.0.1:9";

/** An MP4 whose one track header declares `width` x `height`. */
function mp4(width: number, height: number): Buffer {
  const box = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body]);
  };
  const tkhd = Buffer.alloc(84);
  tkhd.writeUInt32BE(width * 65536, 76);
  tkhd.writeUInt32BE(height * 65536, 80);
  return Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("moov", box("trak", box("tkhd", tkhd)))]);
}

type Reply = { ok: boolean; status: number; json?: () => Promise<unknown>; text?: () => Promise<string>; arrayBuffer?: () => Promise<ArrayBuffer> };
const json = (body: unknown): Reply => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const refused = (status: number, body: string): Reply => ({ ok: false, status, json: async () => JSON.parse(body) as unknown, text: async () => body });

let creds: Record<string, { credential: string; source: CredentialSource } | undefined> = {};
let settingsBag: Record<string, unknown> = {};
let submitReply: () => Reply = () => json({ request_id: "r1" });
let pollReply: () => Reply = () => json({ status: "done", video: { url: CLIP } });
let clipBytes: Buffer = mp4(848, 480);
let ffmpeg: (args: string[]) => Promise<Buffer> = async () => Buffer.alloc(0);
const calls: Array<{ url: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];

vi.mock("../../auth/resolve.js", () => ({
  resolveCredential: async (provider: string) => (creds[provider] ? { provider, ...creds[provider] } : null),
}));
vi.mock("../../settings.js", async (orig) => ({ ...(await orig<typeof import("../../settings.js")>()), loadSettings: () => settingsBag }));
vi.mock("../../ffmpeg-run.js", () => ({ runFfmpeg: (args: string[]) => ffmpeg(args) }));
vi.mock("../web-egress.js", async (orig) => ({
  ...(await orig<typeof import("../web-egress.js")>()),
  canonicalFetch: vi.fn(async (url: string, opts: { headers?: Record<string, string>; body?: string } = {}) => {
    calls.push({ url, headers: opts.headers ?? {}, body: opts.body ? JSON.parse(opts.body) as Record<string, unknown> : undefined });
    // Nothing listens on the local video server's port: the dial fails as a real one would.
    if (url.startsWith(CLOSED)) throw new Error("connect ECONNREFUSED 127.0.0.1:9");
    if (url === SUBMIT) return submitReply();
    if (url === POLL) return pollReply();
    if (url === CLIP) return { ok: true, status: 200, arrayBuffer: async () => clipBytes.buffer.slice(clipBytes.byteOffset, clipBytes.byteOffset + clipBytes.length) };
    throw new Error(`unexpected fetch: ${url}`);
  }),
}));

const { generateVideoTool } = await import("./generate-video.js");
const { namePickedFile } = await import("../../tool-execution/resolve-tool.js");
const { GENERATE_VIDEO_PARAMETERS } = await import("./generate-video-args.js");
const { XAI_VIDEO_MODELS } = await import("./xai-video-models.js");
const { COMPACT_PARAM_DESCRIPTION_MAX } = await import("../tier-tool-set.js");

const XAI_KEY = { credential: "xai-key", source: "env" } as const;
const XAI_OAUTH = { credential: "xai-oauth", source: "oauth" } as const;
const V15 = "grok-imagine-video-1.5";

let saved: LAXConfig | undefined;
let savedLaxDir: string | undefined;
let workspace = "";
let laxDir = "";
let photo = "";

beforeAll(() => {
  try { saved = getRuntimeConfig(); } catch { saved = undefined; }
  savedLaxDir = process.env.LAX_DATA_DIR;
  workspace = mkdtempSync(join(tmpdir(), "lax-generate-video-"));
  laxDir = mkdtempSync(join(tmpdir(), "lax-generate-video-data-"));
  process.env.LAX_DATA_DIR = laxDir;
  setRuntimeConfig({ ...(saved ?? {}), workspace, videoServerUrl: CLOSED } as unknown as LAXConfig);
  // The most recent local image: what a prompt that says "this photo" falls
  // back to when a call names no image of its own.
  mkdirSync(join(workspace, "images"), { recursive: true });
  photo = join(workspace, "images", "start.png");
  writeFileSync(photo, PNG);
});
afterAll(() => {
  if (saved) setRuntimeConfig(saved);
  if (savedLaxDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = savedLaxDir;
  rmSync(workspace, { recursive: true, force: true });
  rmSync(laxDir, { recursive: true, force: true });
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  creds = { xai: XAI_OAUTH };
  settingsBag = { provider: "anthropic" };
  submitReply = () => json({ request_id: "r1" });
  pollReply = () => json({ status: "done", video: { url: CLIP } });
  clipBytes = mp4(848, 480);
  ffmpeg = async () => Buffer.alloc(0);
  calls.length = 0;
});
afterEach(() => { vi.useRealTimers(); });

/** Run the tool, stepping past the wait before each poll until it is done.
 *  setImmediate is real here: it lets the image decoding, which runs off the
 *  main thread, get on between steps. */
async function run(args: Record<string, unknown>): Promise<ToolResult> {
  let done = false;
  namePickedFile(generateVideoTool, args, undefined); // as the dispatcher does before the call is judged
  const pending = Promise.resolve(generateVideoTool.execute(args)).finally(() => { done = true; });
  while (!done) {
    await vi.advanceTimersByTimeAsync(5000);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return pending;
}
const submitted = (): Record<string, unknown> | undefined => calls.find((c) => c.url === SUBMIT)?.body;
const dialedXai = (): string[] => calls.map((c) => c.url).filter((u) => u.startsWith("https://api.x.ai/"));
const dialedLocal = (): string[] => calls.map((c) => c.url).filter((u) => u.startsWith(CLOSED));

describe("the schema a model sees", () => {
  const props = (GENERATE_VIDEO_PARAMETERS as { properties: Record<string, { description: string; enum?: unknown }> }).properties;
  const XAI_PARAMS = ["duration", "model", "resolution", "aspect_ratio", "first_frame", "last_frame", "reference_images", "save_last_frame"];

  it("names every xAI video model, so a new one is offered or this fails", () => {
    for (const id of Object.keys(XAI_VIDEO_MODELS)) expect(props.model.description, id).toContain(id);
  });

  it("keeps each xAI parameter's description whole for a small model", () => {
    // Over the limit a description is cut at its first full stop, which in
    // "grok-imagine-video-1.5" is the middle of the model's name.
    for (const name of XAI_PARAMS) {
      expect(props[name].description.length, name).toBeLessThanOrEqual(COMPACT_PARAM_DESCRIPTION_MAX);
    }
  });

  it("names the allowed resolutions and shapes in text, never as an enum that would answer before xAI does", () => {
    expect(props.resolution.description).toContain("480p, 720p or 1080p");
    expect(props.aspect_ratio.description).toContain("1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 21:9 or 5:2");
    for (const name of XAI_PARAMS) expect(props[name].enum, name).toBeUndefined();
  });
});

describe("what a call sends to xAI", () => {
  it("with none of the newer options: the same body as before, on the same model", async () => {
    const r = await run({ prompt: "a fox running" });
    expect(r.isError).toBeFalsy();
    expect(submitted()).toEqual({ model: "grok-imagine-video", prompt: "a fox running", duration: 8 });
    expect(calls.map((c) => c.url)).toEqual([SUBMIT, POLL, CLIP]);
    expect(calls[0].headers.Authorization).toBe("Bearer xai-oauth");
  });

  it("model, resolution and aspect ratio ride as given; blank options are absent", async () => {
    await run({ prompt: "a fox", model: "1.5", resolution: "1080P", aspect_ratio: "9:16", duration: 1, first_frame: "", last_frame: "  " });
    expect(submitted()).toEqual({ model: V15, prompt: "a fox", duration: 1, resolution: "1080p", aspect_ratio: "9:16" });
  });

  it("a local first_frame is sent as the `image` data URL, a URL as it is", async () => {
    await run({ prompt: "the fox turns", model: V15, first_frame: photo });
    expect(submitted()).toEqual({ model: V15, prompt: "the fox turns", duration: 8, image: { url: PNG_DATA_URL } });
    calls.length = 0;
    await run({ prompt: "the fox turns", first_frame: "https://pics.example/start.png", last_frame: "https://pics.example/end.png", model: V15 });
    expect(submitted()).toMatchObject({ image: { url: "https://pics.example/start.png" }, last_frame: { url: "https://pics.example/end.png" } });
  });

  it("reference images arrive as an array or as a JSON-encoded string, local files inlined", async () => {
    for (const reference_images of [[photo, "https://pics.example/b.png"], JSON.stringify([photo, "https://pics.example/b.png"])]) {
      calls.length = 0;
      await run({ prompt: "a fox", reference_images });
      expect(submitted()?.reference_images).toEqual([{ url: PNG_DATA_URL }, { url: "https://pics.example/b.png" }]);
    }
  });
});

describe("an exact first frame is never replaced by a guess", () => {
  it("a prompt that points at an earlier image still picks up the most recent one when the call names none", async () => {
    const r = await run({ prompt: "animate this photo" });
    expect(submitted()?.reference_images).toEqual([{ url: PNG_DATA_URL }]);
    expect(r.content).toContain("(auto-selected from chat");
  });

  it("the same prompt with a first_frame sends that frame and no reference image", async () => {
    const r = await run({ prompt: "animate this photo", first_frame: "https://pics.example/start.png" });
    expect(submitted()).toEqual({ model: "grok-imagine-video", prompt: "animate this photo", duration: 8, image: { url: "https://pics.example/start.png" } });
    expect(r.content).toContain("First frame: https://pics.example/start.png");
    expect(r.content).toContain("Reference image used: none");
    expect(r.content).not.toContain("auto-selected");
  });

  it("a first_frame that names no file is an error, and nothing is sent", async () => {
    const r = await run({ prompt: "animate this photo", first_frame: "shots/missing-frame.png" });
    expect(r).toMatchObject({ isError: true, content: 'first_frame: no image file at "shots/missing-frame.png". Pass a path to an existing image or an https URL.' });
    expect(calls).toEqual([]);
  });
});

describe("what the result reports", () => {
  it("the model, the resolution asked for and the size the saved file really has", async () => {
    clipBytes = mp4(1280, 720);
    pollReply = () => json({ status: "done", video: { url: CLIP }, model: V15 });
    const r = await run({ prompt: "a fox", model: V15, resolution: "1080p", duration: 6 });
    expect(r.isError).toBeFalsy();
    const text = String(r.content);
    expect(text).toContain(`Model: ${V15}\n`);
    expect(text).toContain("Duration: 6s\n");
    expect(text).toContain("Resolution requested: 1080p\n");
    expect(text).toContain("Actual size: 1280x720\n");
    const savedPath = /Saved: (.+)/.exec(text)?.[1] ?? "";
    expect(readFileSync(savedPath).equals(clipBytes)).toBe(true);
    expect((r as { _media?: unknown })._media).toEqual({ kind: "video", path: savedPath, mime: "video/mp4" });
  });

  it("a call that set no resolution says so, and a model xAI swapped is named", async () => {
    pollReply = () => json({ status: "done", video: { url: CLIP }, model: "grok-imagine-video-1.5-lite" });
    const text = String((await run({ prompt: "a fox", model: V15 })).content);
    expect(text).toContain(`Model: grok-imagine-video-1.5-lite (asked for ${V15})\n`);
    expect(text).toContain("Resolution requested: not set (xAI's default)\n");
    expect(text).toContain("Actual size: 848x480\n");
  });

  it("a clip shortened to the model's limit says what was asked", async () => {
    const text = String((await run({ prompt: "a fox", duration: 15, reference_images: [photo] })).content);
    expect(submitted()?.duration).toBe(10);
    expect(text).toContain("Duration: 10s (asked for 15s; grok-imagine-video makes at most 10s with reference images)\n");
  });

  it("the closing frame is saved only when asked, and its path is returned", async () => {
    const ffmpegRuns: string[][] = [];
    ffmpeg = async (args) => { ffmpegRuns.push(args); writeFileSync(args[args.length - 1], PNG); return Buffer.alloc(0); };
    expect(String((await run({ prompt: "a fox" })).content)).not.toContain("Last frame");
    expect(ffmpegRuns).toEqual([]);
    const text = String((await run({ prompt: "a fox", save_last_frame: true })).content);
    const savedPath = /Saved: (.+)/.exec(text)?.[1] ?? "";
    const framePath = savedPath.replace(/\.mp4$/, "_last.png");
    expect(text).toContain(`Last frame saved: ${framePath} (pass it as first_frame to continue from this clip)\n`);
    expect(readFileSync(framePath).equals(PNG)).toBe(true);
  });

  it("without ffmpeg the video is still returned, with why there is no frame", async () => {
    ffmpeg = async () => { throw new Error("ffmpeg spawn error: spawn ffmpeg ENOENT"); };
    const r = await run({ prompt: "a fox", save_last_frame: true });
    expect(r.isError).toBeFalsy();
    expect((r as { _media?: { kind: string } })._media?.kind).toBe("video");
    expect(r.content).toContain("Last frame not saved: ffmpeg is not available (ffmpeg spawn error: spawn ffmpeg ENOENT)\n");
  });
});

describe("when xAI says no, its answer is the result", () => {
  it("a refused submit returns xAI's status and body, and nothing else is tried", async () => {
    const body = '{"code":"invalid_argument","error":"Resolution 1080p is not available for reference-to-video on this plan."}';
    submitReply = () => refused(400, body);
    const r = await run({ prompt: "a fox", model: V15, resolution: "1080p", reference_images: [photo] });
    expect(r).toMatchObject({ isError: true, content: `xAI video submit failed (400): ${body}` });
    expect(calls.map((c) => c.url)).toEqual([SUBMIT]);
  });

  it("a job that fails returns xAI's error code and message", async () => {
    pollReply = () => json({ status: "failed", error: { code: "failed_precondition", message: "The model cannot process the requested resolution." } });
    const r = await run({ prompt: "a fox", resolution: "1080p" });
    expect(r).toMatchObject({ isError: true, content: "xAI video generation failed (failed_precondition: The model cannot process the requested resolution.). request=r1" });
    expect(calls.map((c) => c.url)).toEqual([SUBMIT, POLL]);
  });

  it("a model xAI does not know is sent as named and its rejection returned", async () => {
    submitReply = () => refused(404, '{"error":"The model grok-imagine-video-9 does not exist or your team does not have access to it."}');
    const r = await run({ prompt: "a fox", model: "grok-imagine-video-9" });
    expect(submitted()?.model).toBe("grok-imagine-video-9");
    expect(r.isError).toBe(true);
    expect(r.content).toContain("(404)");
    expect(r.content).toContain("grok-imagine-video-9 does not exist");
  });

  it("a combination the docs rule out for the model is refused before anything is sent", async () => {
    const r = await run({ prompt: "a fox", last_frame: "https://pics.example/end.png" });
    expect(r).toMatchObject({ isError: true, content: "xAI's video docs: grok-imagine-video cannot pin a last frame; grok-imagine-video-1.5 can." });
    expect(calls).toEqual([]);
  });

  it("no xAI failure, a timeout included, moves the call to local CogVideoX", async () => {
    for (const failure of ["Request timeout after 60000ms", "The operation was aborted", "fetch failed"]) {
      calls.length = 0;
      submitReply = () => { throw new Error(failure); };
      const r = await run({ prompt: "a fox" });
      expect(r).toMatchObject({ isError: true, content: `xAI video generation failed: ${failure}` });
      expect(dialedLocal()).toEqual([]);
    }
  });
});

describe("the paid-key protection is unchanged", () => {
  it("the SuperGrok sign-in is what the newer options run on, with paid keys off", async () => {
    creds = { xai: XAI_OAUTH };
    const r = await run({ prompt: "a fox", model: V15, resolution: "720p", first_frame: photo });
    expect(r.isError).toBeFalsy();
    expect(calls.filter((c) => c.url.startsWith("https://api.x.ai/")).map((c) => c.headers.Authorization)).toEqual(["Bearer xai-oauth", "Bearer xai-oauth"]);
  });

  it("with only an API key and paid keys off, no option reaches xAI: forced is refused, default is not rerouted", async () => {
    creds = { xai: XAI_KEY };
    const options = { model: V15, resolution: "1080p", first_frame: photo, save_last_frame: true };
    const forced = await run({ prompt: "a fox", provider: "grok", ...options });
    expect(forced).toMatchObject({ isError: true, content: "Paid API video generation is off — turn on 'Allow paid API keys for images and video' in Settings → Media." });
    const byDefault = await run({ prompt: "a fox", ...options });
    expect(byDefault.isError).toBe(true);
    expect(byDefault.content).toContain("model, resolution, first_frame only work on xAI Grok Imagine");
    expect(dialedXai()).toEqual([]);
    expect(dialedLocal()).toEqual([]);
  });

  it("with paid keys on, the key is used as before", async () => {
    creds = { xai: XAI_KEY };
    settingsBag = { provider: "anthropic", allowPaidMediaApis: true };
    await run({ prompt: "a fox", model: V15 });
    expect(calls[0]).toMatchObject({ url: SUBMIT, headers: { Authorization: "Bearer xai-key" }, body: { model: V15 } });
  });
});

describe("local CogVideoX", () => {
  it("refuses an option only xAI acts on, naming it, without starting a clip", async () => {
    const r = await run({ prompt: "a fox", provider: "local", resolution: "1080p" });
    expect(r).toMatchObject({ isError: true });
    expect(r.content).toContain("resolution only works on xAI Grok Imagine");
    expect(calls).toEqual([]);
  });

  it("a plain call still goes to the local server", async () => {
    const r = await run({ prompt: "a fox", provider: "local" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("Video server is not running.");
    expect(dialedLocal()).toEqual([`${CLOSED}/health`]);
  });
});
