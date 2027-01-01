// In a chat restricted after a leak a tool sends the very content its call was
// judged by: a file that changed since is not sent, and what is served is a copy of
// it, never the file itself, which can change after.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getApprovalManager } from "../approval-manager.js";
import { saveProfileName } from "../autonomy/profile-store.js";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { inPng } from "../media-check/notes.test-helper.js";
import { SecurityLayer } from "../security/index.js";
import { acquireTurn, noteTurnOp, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { markSessionBreach } from "../threat/canaries.js";
import { ThreatEngine } from "../threat/threat-engine.js";
import { sendFileTool } from "../tools/file-delivery-tools.js";
import { sendImageTool, sendVideoTool } from "../tools/media-send-tools.js";
import { REAL_MEDIA } from "../tools/shared/real-media.test-helper.js";
import type { LAXConfig, ServerEvent, ToolDefinition, ToolResult } from "../types.js";
import * as read from "./genuine-media.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

const root = mkdtempSync(join(tmpdir(), "lax-checked-")), workspace = join(root, "workspace"), images = join(workspace, "images");
const OTHER = inPng("tEXt", Buffer.from("Comment\0another one"));
let saved: LAXConfig | undefined, n = 0, chat = "", op = "";

beforeAll(() => {
  try { saved = getRuntimeConfig(); } catch { saved = undefined; }
  setRuntimeConfig({ ...(saved ?? {}), workspace } as unknown as LAXConfig);
  vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
  mkdirSync(images, { recursive: true });
  saveProfileName("Autonomous", true);
});
afterAll(() => { vi.unstubAllEnvs(); if (saved) setRuntimeConfig(saved); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => {
  releaseTurn(chat);
  chat = `checked-${++n}`;
  const turn = new AbortController();
  acquireTurn(chat, turn);
  recordTurnStarter(chat, OWNER_TURN);
  noteTurnOp(chat, turn.signal, op = `op-${n}`);
});

/** The call through every real gate to the real tool; `between` is what happens
 *  after the last check and before the tool looks. */
async function send(real: ToolDefinition, path: string, restricted = true, between = (): void => {}): Promise<{ result: ToolResult | undefined; cards: number }> {
  let result: ToolResult | undefined, cards = 0, outcome: unknown;
  const threatEngine = new ThreatEngine(join(root, "threat"), chat);
  if (restricted) markSessionBreach(chat);
  const tool: ToolDefinition = { ...real, execute: async (args) => { between(); return (result = await real.execute(args)); } };
  const onEvent = (e: ServerEvent): void => { if (e.type === "approval_requested") { cards++; getApprovalManager().resolveApproval(e.approvalId, false); } };
  outcome = await dispatchOne({ id: `call-${++n}`, name: real.name, args: { path } }, { toolMap: new Map([[real.name, tool]]), security: new SecurityLayer(workspace, "unrestricted"), sessionId: chat, callContext: "local", onEvent, threatEngine, operationId: op } as never);
  if (!result) throw new Error(`it did not run: ${JSON.stringify(outcome).slice(0, 400)}`);
  return { result, cards };
}
const servedPath = (result: ToolResult | undefined): string => (result as unknown as { _media: { path: string } })._media.path;

describe("a file sent in a restricted chat", () => {
  it.each<[string, ToolDefinition, string, Buffer | string, Buffer | string]>([
    ["send_image", sendImageTool, "it.png", REAL_MEDIA.png, OTHER],
    ["send_video", sendVideoTool, "it.mp4", REAL_MEDIA.mp4, Buffer.concat([REAL_MEDIA.mp4, Buffer.alloc(8)])],
    ["send_file", sendFileTool, "it.txt", "harbour hours", "other hours"],
  ])("%s sends what was judged and nothing that took its place", async (_name, tool, name, first, second) => {
    const path = join(workspace, name);
    writeFileSync(path, first);
    const sent = await send(tool, path);
    expect(sent.cards).toBe(0);
    expect(readFileSync(servedPath(sent.result))).toEqual(Buffer.from(first));
    const swapped = await send(tool, path, true, () => writeFileSync(path, second));
    expect(swapped.result).toMatchObject({ isError: true, content: expect.stringContaining("changed after it was checked") });
    expect(swapped.result).not.toHaveProperty("_media");
  });

  it("is served as a copy, also from the folder pictures are served from", async () => {
    const path = join(images, "mine.png");
    writeFileSync(path, REAL_MEDIA.png);
    expect(servedPath((await send(sendImageTool, path, false)).result)).toBe(path);
    const served = servedPath((await send(sendImageTool, path)).result);
    expect(served).not.toBe(path);
    writeFileSync(path, OTHER);
    expect(readFileSync(served)).toEqual(REAL_MEDIA.png);
  });

  it("is named by the whole of its content, and keeps that name when it is sent again", async () => {
    const path = join(workspace, "again.png"), sha = createHash("sha256").update(REAL_MEDIA.png).digest("hex");
    // One that was staged over and over before keeps one hash.
    const grown = join(workspace, `${sha.slice(0, 8)}-${sha.slice(0, 8)}-${sha.slice(0, 8)}-again.png`);
    writeFileSync(grown, REAL_MEDIA.png);
    expect(servedPath((await send(sendImageTool, grown, false)).result)).toBe(join(images, `${sha.slice(0, 8)}-again.png`));
    writeFileSync(path, REAL_MEDIA.png);
    const served = servedPath((await send(sendImageTool, path)).result);
    expect(served).toBe(join(images, `checked-${sha}-again.png`));
    expect(servedPath((await send(sendImageTool, served)).result)).toBe(served);
    expect(servedPath((await send(sendImageTool, grown)).result)).toBe(served);
  });

  // As its bytes stand, and for what stands in them encoded; not again for each look at the call.
  it("is read by its format twice for each content it has", async () => {
    const path = join(workspace, "once.png"), reading = vi.spyOn(read, "readGenuineMedia");
    writeFileSync(path, REAL_MEDIA.png);
    expect((await send(sendImageTool, path)).cards).toBe(0);
    expect(reading).toHaveBeenCalledTimes(2);
    reading.mockRestore();
  });
});
