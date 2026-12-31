// No argument a tool's row declares as a path, or as a place the tool resolves
// itself, is looked for on disk when it names another computer: on Windows the
// look contacts that computer. Counted by a pipe of this computer under its
// network spelling, which hears each open. The list is built from the rows and
// the runtime catalog, so a new tool's path is judged here from its first day.
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getApprovalManager } from "../approval-manager.js";
import { saveProfileName } from "../autonomy/profile-store.js";
import { orphanedModulesMiddleware } from "../canonical-loop/middlewares/orphaned-modules.js";
import { postEditDiagnosticsMiddleware } from "../canonical-loop/middlewares/post-edit-diagnostics.js";
import { opEditedSourcePaths, verifyGateMiddleware } from "../canonical-loop/middlewares/verify-gate.js";
import type { CanonicalLoopContext } from "../canonical-loop/middlewares/types.js";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { SecurityLayer } from "../security/index.js";
import { otherComputerRefusal } from "../security/layer/other-computer.js";
import { acquireTurn, releaseTurn } from "../session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../session/turn-starter.js";
import { markSessionBreach } from "../threat/canaries.js";
import type { PathArgSpec } from "../tool-policy/tool-policies.types.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { bulkReplaceTool } from "../tools/edit-tools.js";
import { globTool } from "../tools/glob-tool.js";
import { collectRuntimeTools } from "../tools/runtime-tool-names.js";
import type { LAXConfig, ServerEvent, ToolDefinition } from "../types.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";

type Args = Record<string, unknown>;
type Schema = { type?: string; enum?: unknown[]; properties?: Record<string, Schema>; items?: Schema; required?: string[] };

const root = mkdtempSync(join(tmpdir(), "lax-far-")), workspace = join(root, "workspace");
// The name ends like source code, so the checks that read an edited file look at it too.
const NAME = `lax-far-${process.pid}.ts`, FAR = `//localhost/pipe/${NAME}`;
const MODES = ["workspace", "common", "unrestricted"] as const;
let listener: Worker | undefined, saved: LAXConfig | undefined, n = 0, chat = "";
let tools = new Map<string, ToolDefinition>();
const settled = (): Promise<void> => new Promise((done) => setTimeout(done, 20));
// In a thread of its own: a synchronous look holds this one until the pipe answers.
const heard = new Int32Array(new SharedArrayBuffer(4));
const opens = (): number => Atomics.load(heard, 0);
const LISTEN = `const { workerData: { pipe, heard }, parentPort } = require("node:worker_threads");
require("node:net").createServer((s) => { Atomics.add(heard, 0, 1); s.on("error", () => {}); s.destroy(); }).listen(pipe, () => parentPort.postMessage("up"));`;

beforeAll(async () => {
  try { saved = getRuntimeConfig(); } catch { saved = undefined; }
  setRuntimeConfig({ ...(saved ?? {}), workspace, enableShell: true, enableHttp: true, enableBrowser: true } as unknown as LAXConfig);
  vi.stubEnv("LAX_DATA_DIR", join(root, "data"));
  mkdirSync(join(workspace, "notes"), { recursive: true });
  writeFileSync(join(workspace, "notes", "a.txt"), "here");
  saveProfileName("Autonomous", true);
  tools = await collectRuntimeTools();
  if (process.platform !== "win32") return;
  listener = new Worker(LISTEN, { eval: true, workerData: { pipe: `\\\\.\\pipe\\${NAME}`, heard } });
  await new Promise((up) => listener!.once("message", up));
}, 120_000);
afterAll(async () => {
  await listener?.terminate();
  vi.unstubAllEnvs();
  if (saved) setRuntimeConfig(saved);
  rmSync(root, { recursive: true, force: true });
});
const newChat = (): void => {
  releaseTurn(chat);
  chat = `far-${++n}`;
  acquireTurn(chat, new AbortController());
  recordTurnStarter(chat, OWNER_TURN);
};
beforeEach(newChat);

/** The call through every real gate, any card answered no; the tool only counts its runs. */
async function make(name: string, args: Args, mode: (typeof MODES)[number]): Promise<{ ran: number; cards: number; said: string }> {
  let ran = 0, cards = 0;
  const tool = { ...tools.get(name)!, execute: async () => { ran++; return { content: "made" }; } } as ToolDefinition;
  const onEvent = (e: ServerEvent): void => { if (e.type === "approval_requested") { cards++; getApprovalManager().resolveApproval(e.approvalId, false); } };
  const result = await dispatchOne({ id: `call-${++n}`, name, args }, { toolMap: new Map([[name, tool]]), security: new SecurityLayer(workspace, mode), sessionId: chat, callContext: "local", onEvent });
  return { ran, cards, said: String(result.content) };
}

const some = (schema: Schema | undefined): unknown => {
  if (schema?.enum) return schema.enum[0];
  if (schema?.type === "array") return schema.items?.type === "object" ? [filled(schema.items)] : ["x"];
  if (schema?.type === "object") return filled(schema);
  return schema?.type === "number" || schema?.type === "integer" ? 1 : schema?.type === "boolean" ? false : "x";
};
/** What the schema requires, and nothing that names a path of its own. */
const filled = (schema: Schema | undefined): Args =>
  Object.fromEntries((schema?.required ?? []).map((key) => [key, some(schema?.properties?.[key])]));

/** `far` in the shape the argument takes: one path, a list, a list in JSON, or a list inside each element. */
const shaped = (schema: Schema | undefined, spec: Pick<PathArgSpec, "arg" | "each" | "json">, far: string): unknown => {
  const at = schema?.properties?.[spec.arg];
  if (spec.each) return [{ ...filled(at?.items), [spec.each]: at?.items?.properties?.[spec.each]?.type === "array" ? [far] : far }];
  if (spec.json && at?.type !== "array") return JSON.stringify([far]);
  return at?.type === "array" ? [far] : far;
};

/** One call for every argument of every tool that names a place on disk, and for every action it does so in. */
function callsNaming(far: string): Array<[string, Args]> {
  return Object.entries(TOOL_POLICIES).filter(([name]) => tools.has(name)).flatMap(([name, row]) => {
    const schema = tools.get(name)!.parameters as Schema;
    return [...(row.pathArgs ?? []), ...(row.placeArgs ?? [])].flatMap((spec: PathArgSpec | { arg: string; each?: string }) =>
      (("forActions" in spec && spec.forActions) || [undefined]).map((action): [string, Args] =>
        [name, { ...filled(schema), ...(action ? { action } : {}), [spec.arg]: shaped(schema, spec, far) }]));
  });
}

describe("a path on another computer, in every argument that names a place on disk", () => {
  it("covers the tools that take one", () => {
    const named = new Set(callsNaming(FAR).map(([name, args]) => `${name}.${Object.keys(args).join()}`).map((key) => key.split(".")[0]));
    const declaring = Object.entries(TOOL_POLICIES).filter(([, row]) => row.pathArgs || row.placeArgs).map(([name]) => name);
    expect(declaring.filter((name) => !named.has(name))).toEqual([]);
    expect(declaring.length).toBeGreaterThan(50);
  });
});

describe.runIf(process.platform === "win32")("on Windows", () => {
  it("the pipe hears the disk being asked", async () => {
    const before = opens();
    try { statSync(FAR); } catch { /* the pipe hangs up */ }
    await settled();
    expect(opens()).toBeGreaterThan(before);
  });

  for (const mode of MODES) for (const restricted of [false, true]) {
    it(`nothing asks the disk, no card is raised and no tool runs (${mode}${restricted ? ", restricted chat" : ""})`, async () => {
      const wrong: string[] = [];
      for (const [name, args] of callsNaming(FAR)) {
        newChat();
        if (restricted) markSessionBreach(chat);
        const before = opens();
        const { ran, cards, said } = await make(name, args, mode);
        await settled();
        if (opens() !== before || ran || cards || !said.includes("is not on this computer")) wrong.push(`${name} ${JSON.stringify(args)}: opens ${opens() - before}, ran ${ran}, cards ${cards}: ${said.slice(0, 200)}`);
      }
      expect(wrong).toEqual([]);
    }, 240_000);
  }

  const P = `pipe\\${NAME}`;
  const SPELLINGS = [
    `\\\\localhost\\${P}`, `\\/localhost\\pipe/${NAME}`, `/\\localhost/${P}`, `///localhost/pipe/${NAME}`,
    `\\\\?\\UNC\\localhost\\${P}`, `//?/unc/localhost/pipe/${NAME}`, `\\\\.\\UNC\\localhost\\${P}`, `\\\\.\\${P}`, `//./pipe/${NAME}`,
    `\\\\?\\GLOBALROOT\\Device\\Mup\\localhost\\${P}`, `\\??\\UNC\\localhost\\${P}`,
    `  \\\\localhost\\${P}`, `\t//localhost/pipe/${NAME}`, `\uFEFF\\\\localhost\\${P}`, `\u00A0//localhost/pipe/${NAME}`,
    `\\\\localhost.\\${P}`, `\\\\localhost \\${P}`, `\\\\localhost@80\\${P}`, `\\\\localhost@SSL\\${P}`, `\\\\localhost@SSL@443\\DavWWWRoot\\${P}`,
    `\\\\127.0.0.1\\${P}`, `\\\\2130706433\\${P}`, `\\\\0--1.ipv6-literal.net\\${P}`, `\\\\localhost\\c$\\${NAME}`,
    `file://localhost/pipe/${NAME}`, `file:////localhost/pipe/${NAME}`, `%LOGONSERVER%\\${P}`,
    `.///localhost/pipe/${NAME}`, `workspace///localhost/pipe/${NAME}`, `~///localhost/pipe/${NAME}`, `/c///localhost/pipe/${NAME}`, `/tmp///localhost/pipe/${NAME}`,
  ];
  // Each kind of argument once, the dispatcher's own path included.
  const KINDS: Array<[string, (far: string) => Args]> = [
    ["read", (path) => ({ path })], ["write", (path) => ({ path, content: "x" })], ["delete_file", (path) => ({ path })], ["view_image", (path) => ({ path })],
    ["email_send", (path) => ({ to: "a@b.co", subject: "s", text: "t", attachments: JSON.stringify([path]) })],
    ["http_request", (path) => ({ url: "https://example.com/", method: "GET", save_to: path })],
    ["process_start", (path) => ({ command: "node -v", cwd: path })], ["sql_schema", (path) => ({ database: path })],
  ];
  it.each(SPELLINGS)("is not asked about however it is spelled: %j", async (spelled) => {
    for (const mode of ["common", "unrestricted"] as const) for (const [name, args] of KINDS) {
      newChat();
      const before = opens();
      await make(name, args(spelled), mode);
      await settled();
      expect(opens() - before, `${name}, ${mode}`).toBe(0);
    }
  }, 60_000);

  it("is judged as repaired, whatever key it came under", async () => {
    const before = opens();
    const said = (await make("write", { "<|message|>path": FAR, content: "x" }, "unrestricted")).said;
    await settled();
    expect([opens() - before, said.includes("is not on this computer")]).toEqual([0, true]);
  });

  it("is not asked about by the checks around a turn's calls, before they run or after they were refused", async () => {
    const op = { id: `op-far-${process.pid}`, sessionId: chat };
    const toolCalls = ["write", "edit", "delete_file"].map((tool, i) => ({ toolCallId: `t${i}`, tool, args: { path: FAR } }));
    const toolResults = toolCalls.map(({ toolCallId }) => ({ toolCallId, content: "refused", status: "blocked" }));
    const ctx = { op, toolCalls, toolResults, currentUserMessage: "" } as unknown as CanonicalLoopContext;
    const before = opens();
    for (const one of [orphanedModulesMiddleware, postEditDiagnosticsMiddleware]) await one.afterModelCall!(ctx);
    for (const one of [verifyGateMiddleware, postEditDiagnosticsMiddleware]) await one.afterToolExecution!(ctx);
    await settled();
    expect([opens() - before, opEditedSourcePaths(op.id)]).toEqual([0, []]);
  });

  it.each([FAR, `{//localhost/pipe,notes}/${NAME.replace("lax", "la*")}`, `//localhost/pipe/${NAME.slice(0, 5)}*`])("is not reached through a search pattern: %s", async (pattern) => {
    const before = opens();
    const found = await globTool.execute({ pattern });
    const replaced = await bulkReplaceTool.execute({ path: ".", glob: pattern, old_string: "a", new_string: "b" });
    await settled();
    expect([opens() - before, found.isError, replaced.isError]).toEqual([0, true, true]);
    expect([found.content, replaced.content].every((said) => String(said).includes("is not on this computer"))).toBe(true);
  });

  it.each([`\\/\\/localhost/pipe/${NAME}`, `+(/|x)/localhost/pipe/${NAME}`, `workspace///localhost/pipe/*`, `\\\\localhost\\pipe\\*`])("is not opened by a search for a pattern that spells one oddly: %s", async (pattern) => {
    const before = opens();
    await globTool.execute({ pattern });
    await bulkReplaceTool.execute({ path: ".", glob: pattern, old_string: "a", new_string: "b" });
    await settled();
    expect(opens() - before).toBe(0);
  });

  it("is the owner's own on the share the workspace is on, and on a mapped drive", () => {
    const refused = (path: string, home = "\\\\nas\\docs\\workspace"): boolean =>
      ["read", "write", "delete_file"].some((name) => otherComputerRefusal(name, { path }, home, chat) !== null);
    expect([refused("notes/a.txt"), refused("//NAS/docs/other/a.txt"), refused("Z:\\a.txt", workspace), refused("C:/Users/a.txt")]).toEqual([false, false, false, false]);
    expect([refused("//nas/private/a.txt"), refused("//nas/docs/a.txt", workspace)]).toEqual([true, true]);
  });
});

describe("a path on this computer", () => {
  it.each(["notes/a.txt", "workspace/notes/a.txt", "./notes/a.txt", join(workspace, "notes", "a.txt"), join(workspace, "notes", "a.txt").replace(/\\/g, "/")])("is read as before: %s", async (path) => {
    for (const mode of MODES) expect((await make("read", { path }, mode)).ran, mode).toBe(1);
  });

  it("is still written, searched and listed", async () => {
    expect((await make("write", { path: "notes/new.txt", content: "x" }, "common")).ran).toBe(1);
    expect(String((await globTool.execute({ pattern: "notes/*.txt" })).content)).toContain("a.txt");
    expect(String((await globTool.execute({ pattern: "*.txt", path: "notes" })).content)).toContain("a.txt");
  });
});
