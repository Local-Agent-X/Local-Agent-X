// "Edit this photo", with no photo named: the tool finds the newest picture. It
// is found before the call is judged, so every check reads it, the card names it
// and the tool opens that one.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fg from "fast-glob";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getApprovalManager } from "../approval-manager.js";
import { saveProfileName } from "../autonomy/profile-store.js";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { SecurityLayer } from "../security/index.js";
import type { LAXConfig, ServerEvent, ToolDefinition } from "../types.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { markSessionBreach } from "../threat/canaries.js";
import { pathSpecsForCall } from "../tool-registry.js";
import { imageTools } from "../tools/image-tools/index.js";
import { PNG_START } from "../tools/shared/media-samples.test-helper.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { filesRead } from "./egress-payload.js";
import { pickedFileOf } from "./internal-args.js";
import { namePickedFile } from "./resolve-tool.js";

const KEY = "token=ghp_0123456789abcdefghijklmnopqrstuvwxyz";
const root = mkdtempSync(join(tmpdir(), "lax-picked-")), workspace = join(root, "workspace"), images = join(workspace, "images"), uploads = join(root, "data", "uploads");
let saved: LAXConfig | undefined;
beforeAll(() => {
  try { saved = getRuntimeConfig(); } catch { saved = undefined; }
  setRuntimeConfig({ ...(saved ?? {}), workspace } as unknown as LAXConfig);
  vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
});
afterAll(() => { vi.unstubAllEnvs(); if (saved) setRuntimeConfig(saved); rmSync(root, { recursive: true, force: true }); });

let n = 0, chat = "", clock = 1_700_000_000;
beforeEach(() => {
  for (const dir of [images, uploads]) { rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); }
  releaseTurn(chat);
  chat = `picked-${++n}`;
  acquireTurn(chat, new AbortController());
  recordTurnStarter(chat, OWNER_TURN);
});
/** A picture newer than every one before it. */
function newest(dir: string, name: string, bytes: string | Buffer): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  utimesSync(path, ++clock, clock);
  return path;
}
const tool = (name: string): ToolDefinition => imageTools.find((one) => one.name === name)!;

/** Each tool that finds a picture itself, with calls that leave it to. */
const LEFT_OUT: Array<[string, string, Record<string, unknown>]> = [
  ["edit_image", "image", { prompt: "make it day" }],
  ["edit_image", "image", { prompt: "make this photo brighter", image: " " }],
  ["generate_video", "reference_images", { prompt: "animate this photo" }],
  ["generate_video", "reference_images", { prompt: "animate this photo", reference_images: [" "], first_frame: "" }],
];
const NAMED: Array<[string, Record<string, unknown>]> = [
  ["edit_image", { prompt: "make this photo brighter", image: "https://pics.example/a.png" }],
  ["edit_image", { prompt: "make this photo brighter", image: "data:image/png;base64,AA==" }],
  ["edit_image", { prompt: "make it day", image: "shots/gone.png" }],
  ["edit_image", { prompt: "make this photo brighter", image: "shots/gone.png" }],
  ["edit_image", { prompt: "make this photo brighter", image: ["shots/gone.png"] }],
  ["generate_video", { prompt: "a fox running" }],
  ["generate_video", { prompt: "animate this photo", first_frame: "shots/gone.png" }],
  ["generate_video", { prompt: "animate this photo", reference_images: ["https://pics.example/a.png"] }],
  ["generate_video", { prompt: "animate this photo", provider: "local" }],
];

/** The call through every real gate with its own tool, which only notes what it
 *  was given; any card is answered yes. */
async function make(name: string, args: Record<string, unknown>, meanwhile = (): void => {}): Promise<{ given: Record<string, unknown>[]; cards: string[]; content: string }> {
  const given: Record<string, unknown>[] = [], cards: string[] = [];
  const noting = { ...tool(name), execute: async (got: Record<string, unknown>) => { given.push(got); return { content: "made" }; } } as ToolDefinition;
  const onEvent = (e: ServerEvent): void => {
    if (e.type !== "approval_requested") return;
    cards.push(JSON.stringify(e));
    meanwhile();
    getApprovalManager().resolveApproval(e.approvalId, true);
  };
  const { content } = await dispatchOne({ id: `call-${++n}`, name, args }, {
    toolMap: new Map([[name, noting]]), security: new SecurityLayer(workspace, "workspace"), sessionId: chat, callContext: "local", onEvent,
  });
  return { given, cards, content };
}

describe("a picture the call leaves to the tool", () => {
  it.each(LEFT_OUT)("%s: is written into %s, and every check is given that file: %j", (name, arg, args) => {
    newest(images, "older.png", PNG_START);
    const path = newest(uploads, "bank.png", PNG_START), called = { ...args };
    namePickedFile(tool(name), called, chat);
    expect(called[arg]).toBe(path);
    expect(pickedFileOf(called)).toBe(path);
    expect(filesRead(name, called, chat)).toEqual([path]);
  });

  it.each(NAMED)("%s: nothing is picked for %j", (name, args) => {
    newest(images, "older.png", PNG_START);
    const called = { ...args };
    namePickedFile(tool(name), called, chat);
    expect(called).toEqual(args);
  });

  it.each(LEFT_OUT)("%s: one that holds a key is refused, as it is by name (%s, %j)", async (name, arg, args) => {
    saveProfileName("Autonomous", true);
    const path = newest(uploads, "bank.png", `${KEY}\n`);
    expect((await make(name, { ...args, [arg]: path })).given).toEqual([]);
    expect((await make(name, args)).given).toEqual([]);
  });

  it.each(LEFT_OUT)("%s: the card names it, and the tool gets that one though a newer came since (%s, %j)", async (name, arg, args) => {
    const path = newest(uploads, "holiday.png", PNG_START);
    markSessionBreach(chat);
    const { given, cards } = await make(name, args, () => { newest(uploads, "later.png", `${KEY}\n`); });
    expect(cards.join()).toContain("holiday.png");
    expect(given.flatMap((got) => got[arg])).toEqual([path]);
  });

  it("is asked of no tool while it runs: a tool given no picture has none", async () => {
    newest(images, "older.png", PNG_START);
    expect(await tool("edit_image").execute({ prompt: "make this photo brighter" })).toMatchObject({ isError: true, content: expect.stringContaining("No source image") });
  });

  it("goes only into an argument whose path the row has checked", () => {
    newest(images, "older.png", PNG_START);
    const picking = imageTools.filter((one) => one.picksFile);
    expect(picking.map((one) => one.name).sort()).toEqual(["edit_image", "generate_video"]);
    for (const one of picking) {
      const { arg } = one.picksFile!({ prompt: "animate this photo" }, chat)!;
      expect(pathSpecsForCall(one.name, {}).some((spec) => spec.arg === arg && spec.action === "read"), one.name).toBe(true);
    }
  });

  it("is found in the two functions that answer picksFile, and nowhere else", () => {
    const finds = fg.sync("src/**/*.ts", { ignore: ["**/*.test.ts"] }).flatMap((path) => {
      const calls = readFileSync(path, "utf8").split("findRecentLocalImage()").length - 1 - (path.endsWith("image-tools/shared.ts") ? 1 : 0);
      return calls > 0 ? [`${path} ${calls}`] : [];
    });
    expect(finds.sort()).toEqual(["src/tools/image-tools/edit-image.ts 1", "src/tools/image-tools/generate-video.ts 1"]);
  });
});
