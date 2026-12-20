// A step-list advance carried on the call that starts the next step: the key
// never reaches the tool, the list moves on, and the call's result carries the
// new list for the chat. Every provider's calls enter through this one
// dispatch, so the behaviour is the same whichever model sent the key.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// task-tools reads its file path from the data dir at load.
const DATA_DIR = mkdtempSync(join(tmpdir(), "step-advance-carry-"));
process.env.LAX_DATA_DIR = DATA_DIR;
const TASKS_FILE = join(DATA_DIR, "tasks.json");

const { taskTools } = await import("../tools/task-tools.js");
const { dispatchOne } = await import("./dispatch-one.test-helper.js");
const { setAriRequired } = await import("../ari-kernel/state.js");
const { _clearDedupCacheForTests } = await import("./dedup-cache.js");
import type { ServerEvent, ToolDefinition } from "../types.js";

const SESSION = "step-advance-carry-session";
const updatePlan = taskTools.find((t) => t.name === "update_plan")!;

function stubTool(name: string) {
  const execute = vi.fn(async (args: Record<string, unknown>) => ({ content: `${name} ran with ${JSON.stringify(Object.keys(args).filter((k) => !k.startsWith("_")))}` }));
  const tool = { name, description: name, readOnly: true, concurrencySafe: true, parameters: { type: "object", properties: { path: { type: "string" } } }, execute } as unknown as ToolDefinition;
  return { tool, execute };
}

async function seedPlan(): Promise<void> {
  await updatePlan.execute({ _sessionId: SESSION, items: [
    { content: "Read the file", status: "in_progress" },
    { content: "Edit it", status: "pending" },
  ] });
}

/** The call's result metadata as the chat receives it (the tool_end event). */
async function call(name: string, tool: ToolDefinition, args: Record<string, unknown>, id: string) {
  let metadata: { plan?: Array<{ text: string; status: string }> } | undefined;
  const onEvent = (e: ServerEvent) => { if (e.type === "tool_end") metadata = (e as { metadata?: typeof metadata }).metadata; };
  await dispatchOne({ id, name, args }, { toolMap: new Map([[name, tool]]), security: undefined as never, sessionId: SESSION, callContext: "api", onEvent });
  return { metadata };
}

beforeAll(() => setAriRequired(false));
afterAll(() => { setAriRequired(true); try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* win locks */ } });
beforeEach(() => { _clearDedupCacheForTests(); try { if (existsSync(TASKS_FILE)) unlinkSync(TASKS_FILE); } catch { /* ignore */ } });

describe("advance_plan carried on a tool call", () => {
  it("moves the list on, keeps the key from the tool, and returns the new list", async () => {
    await seedPlan();
    const read = stubTool("read_stub");
    const r = await call("read_stub", read.tool, { path: "a.txt", advance_plan: true }, "c1");
    const passed = read.execute.mock.calls[0]![0] as Record<string, unknown>;
    expect(passed).not.toHaveProperty("advance_plan");
    expect(passed.path).toBe("a.txt");
    expect(r.metadata?.plan).toEqual([
      { text: "Read the file", status: "completed" },
      { text: "Edit it", status: "in_progress" },
    ]);
  });

  it("accepts the string form a model may send", async () => {
    await seedPlan();
    const read = stubTool("read_stub");
    const r = await call("read_stub", read.tool, { path: "b.txt", advance_plan: "true" }, "c2");
    expect(r.metadata?.plan?.[1]?.status).toBe("in_progress");
  });

  it("leaves the list alone when the key is false or absent", async () => {
    await seedPlan();
    const read = stubTool("read_stub");
    const r1 = await call("read_stub", read.tool, { path: "c.txt", advance_plan: false }, "c3");
    const r2 = await call("read_stub", read.tool, { path: "d.txt" }, "c4");
    expect(r1.metadata?.plan).toBeUndefined();
    expect(r2.metadata?.plan).toBeUndefined();
    expect(read.execute.mock.calls[0]![0]).not.toHaveProperty("advance_plan");
  });

  it("does nothing in a session with no list", async () => {
    const read = stubTool("read_stub");
    const r = await call("read_stub", read.tool, { path: "e.txt", advance_plan: true }, "c5");
    expect(r.metadata?.plan).toBeUndefined();
    expect(read.execute).toHaveBeenCalledTimes(1);
  });
});
