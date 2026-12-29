// The dispatcher's stamps are not the model's arguments. Code that checks,
// counts or hashes a call's arguments meets them on every real call and on no
// test that hands a tool bare ones: memory_save took `_onEvent` for a stray
// argument and refused every call a model made (2026-12-28), and three keys
// built from a whole call held its own id, so no two calls were ever the same.
// Everything here goes in through executeToolCalls. That no file keeps a list
// of stamp names of its own is internal-args.test.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "stamped-args-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dir;

const { MemoryIndex } = await import("../memory/index.js");
const { createMemoryTools } = await import("../memory/tools.js");
const { dispatchOne } = await import("./dispatch-one.test-helper.js");
const { setAriRequired } = await import("../ari-kernel/state.js");
const { ThreatEngine } = await import("../threat/threat-engine.js");
const { ToolPolicy } = await import("../tool-policy/index.js");
const { getApprovalManager } = await import("../approval-manager.js");
const { _clearDedupCacheForTests } = await import("./dedup-cache.js");
import type { ServerEvent, ToolDefinition } from "../types.js";

let memory: InstanceType<typeof MemoryIndex>;
let n = 0;
beforeAll(() => {
  setAriRequired(false);
  mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
  memory = new MemoryIndex(dir, { minScore: -1 });
});
beforeEach(() => _clearDedupCacheForTests());
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  setAriRequired(true);
  memory.close();
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const stub = (name: string): { tool: ToolDefinition; seen: Array<Record<string, unknown>> } => {
  const seen: Array<Record<string, unknown>> = [];
  const execute = async (args: Record<string, unknown>) => { seen.push({ ...args }); return { content: "ok" }; };
  return { seen, tool: { name, description: name, parameters: { type: "object", properties: {} }, execute } as unknown as ToolDefinition };
};
const call = (tool: ToolDefinition, args: Record<string, unknown>, over: Partial<Parameters<typeof dispatchOne>[1]> = {}) =>
  dispatchOne({ id: `call-${++n}`, name: tool.name, args }, { toolMap: new Map([[tool.name, tool]]), security: undefined as never, sessionId: "stamped", operationId: "op_stamped", callContext: "local", onEvent: () => {}, ...over });

describe("a call as the dispatcher hands it on", () => {
  it("carries stamps the model never wrote", async () => {
    const { tool, seen } = stub("app_read");
    await call(tool, { app_id: "notes" });
    expect(Object.keys(seen[0])).toEqual(expect.arrayContaining(["_onEvent", "_toolCallId", "_callContext"]));
  });

  const log = (): string => (existsSync(memory.getDailyLogPath()) ? readFileSync(memory.getDailyLogPath(), "utf-8") : "");
  const save = () => createMemoryTools(memory).find((t) => t.name === "memory_save")! as ToolDefinition;

  it("is saved by memory_save when the model gave only content", async () => {
    const said = await call(save(), { content: "looked into the voice sidecar's warm path" });
    expect(String(said.content)).toContain("Saved to daily log");
    expect(log()).toContain("voice sidecar's warm path");
  });

  it("is refused by memory_save, as a failure, for what the model did add, and names only that", async () => {
    const said = await call(save(), { content: "Anna likes blue", key: "colour" });
    expect(String(said.content)).toContain("Unexpected argument(s): key. ");
    expect(said.isError).toBe(true);
    expect(log()).not.toContain("Anna likes blue");
  });

  it("is the same call again to the loop check, whatever its id", async () => {
    const { tool } = stub("app_read");
    const threatEngine = new ThreatEngine(join(dir, "threat"), "stamped");
    let last = "";
    for (let i = 0; i < 12; i++) { _clearDedupCacheForTests(); last = String((await call(tool, { app_id: "notes" }, { threatEngine })).content); }
    expect(last).toContain("same call repeated 12 times");
  });

  it("does not meet a policy's blocked words in what the server stamped", async () => {
    const { tool, seen } = stub("app_read");
    const toolPolicy = new ToolPolicy({ defaultDecision: "allow", rules: [{ id: "no-calls", tool: "app_read", decision: "allow", reason: "read", constraints: { blockedArgs: ["call-"] } }] });
    await call(tool, { app_id: "notes" }, { toolPolicy });
    expect(seen).toHaveLength(1);
    await call(tool, { app_id: "call-list" }, { toolPolicy });
    expect(seen).toHaveLength(1);
  });
});

describe("a card the owner said no to", () => {
  it("is not shown again for the same call under another id", async () => {
    const manager = getApprovalManager(), events: ServerEvent[] = [];
    const ask = (toolCallId: string) => manager.requestApproval({
      asks: [{ kind: "tool-card" }], toolName: "bash", toolCallId, sessionId: "declined", context: "ctx",
      args: { command: "git status", _toolCallId: toolCallId, _callContext: "local", _onEvent: () => {} }, emit: (e: ServerEvent) => events.push(e),
    });
    const cards = () => events.filter((e) => e.type === "approval_requested");
    const first = ask("tc1");
    manager.resolveApproval((cards()[0] as { approvalId: string }).approvalId, false);
    expect(await first).toBe(false);
    expect(await ask("tc2")).toBe(false);
    expect(cards()).toHaveLength(1);
    manager.clearSession("declined");
  });
});
