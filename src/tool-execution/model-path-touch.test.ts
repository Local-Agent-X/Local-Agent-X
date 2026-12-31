// A path a call names is not looked for on disk before the gates have judged it:
// on Windows asking about `//server/share` contacts that server. Counted here by a
// pipe of this computer under its network spelling, which hears each open.
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getApprovalManager } from "../approval-manager.js";
import { saveProfileName } from "../autonomy/profile-store.js";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { SecurityLayer } from "../security/index.js";
import { otherComputerRefusal } from "../security/layer/other-computer.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { markSessionBreach } from "../threat/canaries.js";
import { imageTools } from "../tools/image-tools/index.js";
import { sendFileTool } from "../tools/file-delivery-tools.js";
import { sendImageTool, sendVideoTool } from "../tools/media-send-tools.js";
import { PNG_START } from "../tools/shared/media-samples.test-helper.js";
import type { LAXConfig, ServerEvent, ToolDefinition } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

const root = mkdtempSync(join(tmpdir(), "lax-touch-")), workspace = join(root, "workspace"), NAME = `lax-touch-${process.pid}.png`;
const FAR = `//localhost/pipe/${NAME}`;
let opens = 0, server: Server | undefined, saved: LAXConfig | undefined, n = 0, chat = "";
const settled = (): Promise<void> => new Promise((done) => setTimeout(done, 50));

beforeAll(async () => {
  try { saved = getRuntimeConfig(); } catch { saved = undefined; }
  setRuntimeConfig({ ...(saved ?? {}), workspace } as unknown as LAXConfig);
  vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
  mkdirSync(join(workspace, "images"), { recursive: true });
  writeFileSync(join(workspace, "images", "newest.png"), PNG_START);
  saveProfileName("Autonomous", true);
  if (process.platform !== "win32") return;
  server = createServer((socket) => { opens++; socket.on("error", () => {}); socket.destroy(); });
  await new Promise<void>((up) => server!.listen(`\\\\.\\pipe\\${NAME}`, up));
});
afterAll(async () => {
  await new Promise<void>((down) => (server ? server.close(() => down()) : down()));
  vi.unstubAllEnvs();
  if (saved) setRuntimeConfig(saved);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  releaseTurn(chat);
  chat = `touch-${++n}`;
  acquireTurn(chat, new AbortController());
  recordTurnStarter(chat, OWNER_TURN);
});

/** The call through every real gate, any card answered no. */
async function make(name: string, args: Record<string, unknown>, mode: "workspace" | "common" | "unrestricted"): Promise<number> {
  let ran = 0;
  const tool = { ...(imageTools.find((one) => one.name === name) ?? { name, description: "d", parameters: { type: "object", properties: {} } }), execute: async () => { ran++; return { content: "made" }; } } as ToolDefinition;
  const onEvent = (e: ServerEvent): void => { if (e.type === "approval_requested") getApprovalManager().resolveApproval(e.approvalId, false); };
  await dispatchOne({ id: `call-${++n}`, name, args }, { toolMap: new Map([[name, tool]]), security: new SecurityLayer(workspace, mode), sessionId: chat, callContext: "local", onEvent });
  return ran;
}

// Every other tool whose paths go through the media resolvers, by its row.
const OPENING: Array<[string, Record<string, unknown>]> = Object.entries(TOOL_POLICIES)
  .filter(([name]) => !["edit_image", "generate_video"].includes(name))
  .flatMap(([name, row]) => (row.pathArgs ?? []).filter((spec) => spec.opens).map((spec): [string, Record<string, unknown>] => [name, { [spec.arg]: FAR, text: "here", caption: "here" }]));

const CALLS: Array<[string, Record<string, unknown>]> = [
  ["edit_image", { prompt: "make it day", image: FAR }],
  ["edit_image", { prompt: "make this photo brighter", image: FAR }],
  ["edit_image", { prompt: "make this photo brighter", image: "newest.png", mask: FAR }],
  ["edit_image", { prompt: "make this photo brighter", mask: FAR }],
  ["generate_video", { prompt: "animate this photo", reference_images: [FAR] }],
  ["generate_video", { prompt: "animate this photo", reference_images: JSON.stringify([FAR]) }],
  ["generate_video", { prompt: "animate this photo", first_frame: FAR }],
  ["generate_video", { prompt: "animate this photo", last_frame: FAR }],
];

describe.runIf(process.platform === "win32")("a path on another computer", () => {
  it("is heard by the pipe when the disk is asked about it", async () => {
    const before = opens;
    try { statSync(FAR); } catch { /* the pipe hangs up */ }
    await settled();
    expect(opens).toBeGreaterThan(before);
  });

  it("is opened by none of the tools that look for a picture or a clip", async () => {
    const before = opens;
    for (const name of ["edit_image", "generate_video"]) expect((await imageTools.find((one) => one.name === name)!.execute({ prompt: "p", image: FAR, first_frame: FAR, provider: "grok" })).isError, name).toBe(true);
    for (const tool of [sendImageTool, sendVideoTool, sendFileTool]) expect((await tool.execute({ path: FAR })).content, tool.name).toContain("not on this computer");
    await settled();
    expect(opens).toBe(before);
  });

  it("is the owner's own when the workspace or the session's folder is on that share", () => {
    const share = "\\\\nas\\docs\\workspace";
    const refused = (path: string, root = share): boolean => otherComputerRefusal("send_image", { path }, root, chat) !== null;
    expect(OPENING.length).toBeGreaterThan(5);
    expect([refused("images/a.png"), refused("//NAS/docs/other/a.png")]).toEqual([false, false]);
    expect([refused("//nas/private/a.png"), refused("//other/docs/a.png"), refused("//?/UNC/nas/docs/a.png"), refused("//./pipe/a.png"), refused("images/a.png", "\\\\?\\UNC\\nas\\docs"), refused("//?/UNC/other/a.png", "\\\\?\\UNC\\nas\\docs")]).toEqual([true, true, true, true, true, true]);
  });

  for (const mode of ["workspace", "common", "unrestricted"] as const) {
    it.each([...CALLS, ...OPENING])(`is never asked about, and the call does not run (${mode}): %s %j`, async (name, args) => {
      for (const restricted of [false, true]) {
        if (restricted) markSessionBreach(chat);
        const before = opens;
        const ran = await make(name, args, mode);
        await settled();
        expect({ opens: opens - before, ran }, `restricted: ${restricted}`).toEqual({ opens: 0, ran: 0 });
      }
    });
  }
});
