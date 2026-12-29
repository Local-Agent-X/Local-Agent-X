// What an image engine is sent and what the result says about the picture that
// came back, for every engine edit_image and generate_image can use: a
// see-through source goes out on a solid background, the size asked for is
// asked of the engine in the way it listens to, and a wrong shape is said.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import type { FormData } from "undici";
import { getRuntimeConfig, setRuntimeConfig } from "../../config.js";
import type { LAXConfig } from "../../types.js";

const TOKEN = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "a" } })).toString("base64url")}.sig`;
let returned: Buffer;
const sent: Array<{ url: string; body: unknown }> = [];

vi.mock("../../auth/resolve.js", () => ({
  resolveCredential: async (provider: string) => ({ provider, credential: provider === "codex" ? TOKEN : "key", source: provider === "openai" ? "secrets-store" : "oauth" }),
}));
vi.mock("../../settings.js", async (orig) => ({ ...(await orig<typeof import("../../settings.js")>()), loadSettings: () => ({ allowPaidMediaApis: true }) }));
vi.mock("../web-egress.js", async (orig) => ({
  ...(await orig<typeof import("../web-egress.js")>()),
  canonicalFetch: vi.fn(async (url: string, opts: { body?: unknown } = {}) => {
    sent.push({ url, body: opts.body });
    return {
      ok: true, status: 200, json: async () => ({ data: [url.endsWith("/generations") && url.includes("api.openai.com") ? { url: "https://cdn.example.com/x.png" } : { b64_json: returned.toString("base64") }] }),
      arrayBuffer: async () => returned.buffer.slice(returned.byteOffset, returned.byteOffset + returned.byteLength),
    };
  }),
}));

const { editImageTool } = await import("./edit-image.js");
const { generateImageTool } = await import("./generate-image.js");
const { pinnedFrame } = await import("./xai-video-inputs.js");
const { sizeArg, xaiAspectOf, aspectArg } = await import("./picture-size.js");

const picture = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#4080c0" } }).png().toBuffer();
/** A drawing on nothing: `ink` in the middle, see-through around it, its hidden pixels black. */
const drawing = (ink: string) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="60"><rect x="10" y="15" width="20" height="30" fill="${ink}"/></svg>`)).png().toBuffer();
const dataUrl = (buf: Buffer) => `data:image/png;base64,${buf.toString("base64")}`;

/** The picture each engine was sent, off its own request. */
const ENGINES: Record<string, { picture: (body: unknown) => Promise<Buffer>; asks: (body: unknown) => unknown; portrait: unknown }> = {
  chatgpt: {
    picture: async (body) => Buffer.from(JSON.parse(String(body)).images[0].image_url.split(",")[1], "base64"),
    asks: (body) => /Output image size: \S+/.exec(JSON.parse(String(body)).prompt)?.[0], portrait: "Output image size: 1024x1536",
  },
  grok: {
    picture: async (body) => Buffer.from(JSON.parse(String(body)).image.url.split(",")[1], "base64"),
    asks: (body) => JSON.parse(String(body)).aspect_ratio, portrait: "2:3",
  },
  openai: {
    picture: async (body) => Buffer.from(await ((body as FormData).get("image") as unknown as Blob).arrayBuffer()),
    asks: (body) => (body as FormData).get("size") ?? undefined, portrait: "1024x1536",
  },
};

let saved: LAXConfig | undefined;
let workspace = "";
beforeAll(() => {
  try { saved = getRuntimeConfig(); } catch { saved = undefined; }
  workspace = mkdtempSync(join(tmpdir(), "lax-edit-size-"));
  setRuntimeConfig({ ...(saved ?? {}), workspace } as unknown as LAXConfig);
});
afterAll(() => {
  if (saved) setRuntimeConfig(saved);
  rmSync(workspace, { recursive: true, force: true });
});
beforeEach(async () => { sent.length = 0; returned = await picture(40, 60); });

const corner = async (buf: Buffer) => [...(await sharp(buf).ensureAlpha().raw().toBuffer()).subarray(0, 4)];

describe.each(Object.entries(ENGINES))("an edit on %s", (provider, engine) => {
  const edit = async (args: Record<string, unknown>) => (await editImageTool.execute({ prompt: "make it day", provider, ...args })).content as string;

  it("puts a see-through drawing on a background that shows it, and says so", async () => {
    const said = await edit({ image: dataUrl(await drawing("#000000")) });
    expect(await corner(await engine.picture(sent[0].body))).toEqual([255, 255, 255, 255]);
    expect(said).toContain("filled with white");
    await edit({ image: dataUrl(await drawing("#ffffff")) });
    expect(await corner(await engine.picture(sent[1].body))).toEqual([48, 48, 48, 255]);
  });

  it("sends an opaque picture exactly as it is", async () => {
    const photo = await picture(40, 60);
    const said = await edit({ image: dataUrl(photo) });
    expect((await engine.picture(sent[0].body)).equals(photo)).toBe(true);
    expect(said).not.toContain("filled with");
    expect(engine.asks(sent[0].body)).toBeUndefined();
  });

  it("asks for the size, and says when the shape that came back is another", async () => {
    const image = dataUrl(await picture(40, 60));
    returned = await picture(718, 2188);
    const wrong = await edit({ image, size: "1024x1536" });
    expect(engine.asks(sent[0].body)).toBe(engine.portrait);
    expect(wrong).toContain("Size: 718x2188. This is NOT the shape asked for (1024x1536)");
    returned = await picture(512, 768);
    expect(await edit({ image, size: "1024x1536" })).toContain("Size: 512x768, the shape asked for but not its pixel size");
    returned = await picture(1024, 1536);
    expect(await edit({ image, size: "1024x1536" })).toMatch(/^Size: 1024x1536$/m);
  });

  it("with no size named, says when the result is a different shape from the source", async () => {
    returned = await picture(60, 40);
    expect(await edit({ image: dataUrl(await picture(40, 60)) })).toContain("Size: 60x40. The source is a different shape (40x60).");
  });
});

describe("the size of a picture", () => {
  it("an edit with a size nobody can read is refused before anything is sent", async () => {
    const r = await editImageTool.execute({ prompt: "x", image: dataUrl(await picture(4, 4)), size: "tall" });
    expect(r.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it("generate_image asks ChatGPT and Grok for the aspect, and says when it was not kept", async () => {
    returned = await picture(60, 60);
    for (const provider of ["chatgpt", "grok", "openai"]) {
      expect((await generateImageTool.execute({ prompt: "a fox", aspect: "portrait", provider })).content, provider).toContain("NOT the shape asked for (9:16)");
    }
    expect(JSON.parse(String(sent[0].body)).prompt).toContain("Output image aspect ratio: 9:16");
    expect(JSON.parse(String(sent[1].body)).aspect_ratio).toBe("9:16");
  });

  it("reads sizes and aspects", () => {
    expect([sizeArg("auto"), sizeArg(""), sizeArg(undefined), sizeArg("wide")]).toEqual([undefined, undefined, undefined, "invalid"]);
    expect(sizeArg(" 1024 X 1536 ")).toMatchObject({ width: 1024, height: 1536, label: "1024x1536" });
    expect(xaiAspectOf(sizeArg("1440x3120") as never)).toBe("9:19.5");
    expect(aspectArg("tall")).toBeUndefined();
  });
});

describe("a video's pinned frame", () => {
  it("is put on a solid background too, from a file or inline", async () => {
    const see = await drawing("#000000");
    const file = join(workspace, "frame.png");
    writeFileSync(file, see);
    for (const raw of [file, dataUrl(see)]) {
      const frame = await pinnedFrame("first_frame", raw, undefined) as { url: string };
      expect(await corner(Buffer.from(frame.url.split(",")[1], "base64"))).toEqual([255, 255, 255, 255]);
    }
  });
});
