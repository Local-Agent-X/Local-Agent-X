// Calls made in one step are made in order, and a later one may rest on what an
// earlier one did. A shell command that moves to the background is not done, so
// what the step had not begun is not begun (review 2026-12-29: `cat out.txt`
// ran, and failed, while the build that writes it still went on).
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { _resetInjectQueues, drainInjects, pushInject } from "../agent-loop/inject-queue.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { makeChatToolDispatcher } from "../canonical-loop/index.js";
import { writeOp } from "../ops/op-store.js";
import { holdForSendNow, sendNow } from "../tools/shell-handoff.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { executeToolCalls } from "./execute-tool.js";
import { withStubTools } from "./stub-tool-policy.test-helper.js";

const CHAT = `chat-moved-${process.pid}`;
let n = 0;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Each call is a command of its own, `takes` long, that moves the way bash's does. */
function shell(log: string[], takes: number, opts: { session?: string; longRunAfterMs?: number } = {}): ToolDefinition {
  let k = 0;
  return {
    name: "bash", description: "", parameters: { type: "object", properties: {} },
    execute: async (): Promise<ToolResult> => {
      const me = ++k;
      log.push(`start ${me}`);
      const hold = holdForSendNow(opts.session ?? CHAT, { timeoutMs: 60_000, ...(opts.longRunAfterMs ? { longRunAfterMs: opts.longRunAfterMs } : {}) });
      const done = wait(takes).then(() => { log.push(`end ${me}`); return "ended" as const; });
      const how = await Promise.race([done, new Promise<"moved">((r) => hold.signal!.addEventListener("abort", () => r("moved")))]);
      hold.release();
      return how === "ended" ? { content: "ended" } : { content: "still running", status: "running", metadata: { moved_to_background: true, moved_because: hold.reason() } };
    },
  } as unknown as ToolDefinition;
}

async function step(tools: ToolDefinition[], calls: string[], opId = `op-moved-${process.pid}-${++n}`, session = CHAT) {
  const dispatcher = makeChatToolDispatcher({ tools, sessionId: session, opId, callContext: "local", toolPolicy: withStubTools(tools.map((t) => t.name)) } as never);
  const results = await dispatcher.dispatchBatch!(calls.map((name, i) => ({ toolCallId: `${opId}-${i}`, tool: name, args: { command: `make part-${i}` } })) as never);
  return { opId, text: results.map((r) => String(r.result)), status: results.map((r) => r.status) };
}

describe("a command of a step moves to the background", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));
  afterEach(() => _resetInjectQueues());

  it("because a message waited when it began: the commands after it are not begun", async () => {
    const log: string[] = [];
    pushInject(CHAT, "how far are you?", "i1", undefined, undefined, true);
    const r = await step([shell(log, 3600)], ["bash", "bash", "bash"]);
    await wait(900);
    expect(log).toEqual(["start 1", "end 1"]);
    expect(r.text[0]).toContain("still running");
    for (const text of r.text.slice(1)) {
      expect(text).toMatch(/Not run: the user wanted their message read.*nothing was done/);
      expect(text).toMatch(/moved to the background and has not ended.*process_status/);
    }
    expect(r.status.slice(1)).toEqual(["cancelled", "cancelled"]);
  }, 15_000);

  it("because a message came: the same", async () => {
    const log: string[] = [];
    setTimeout(() => sendNow(CHAT), 200);
    const r = await step([shell(log, 600)], ["bash", "bash"]);
    await wait(600);
    expect(log).toEqual(["start 1", "end 1"]);
    expect(r.text[1]).toMatch(/Not run: the user wanted their message read/);
  });

  it("with the owner's button, or on its own: the same, and it says what for", async () => {
    for (const how of ["by-hand", "long-run"] as const) {
      const log: string[] = [];
      if (how === "by-hand") setTimeout(() => sendNow(CHAT, "by-hand"), 200);
      const r = await step([shell(log, 600, how === "long-run" ? { longRunAfterMs: 200 } : {})], ["bash", "bash"]);
      await wait(600);
      expect(log).toEqual(["start 1", "end 1"]);
      expect(r.text[1]).toMatch(/Not run: a command before it in this step moved to the background and has not ended, so nothing was done/);
      expect(r.text[1]).not.toMatch(/message/);
    }
  });

  it("in a worker's step: the same", async () => {
    const opId = `op-moved-worker-${process.pid}`;
    writeOp({ id: opId, type: "freeform", task: "t", lane: "background", status: "running", sessionId: opId, ownerId: "local-user", visibility: "private", attemptCount: 0, createdAt: new Date().toISOString() } as never);
    const log: string[] = [];
    const r = await step([shell(log, 600, { session: opId, longRunAfterMs: 200 })], ["bash", "bash"], opId, opId);
    await wait(600);
    expect(log).toEqual(["start 1", "end 1"]);
    expect(r.text[1]).toMatch(/Not run: a command before it/);
  });

  it("before a restart: the step made again still does not begin them", async () => {
    const log: string[] = [];
    setTimeout(() => sendNow(CHAT), 200);
    const { opId } = await step([shell(log, 600)], ["bash"]);
    const again = await step([shell(log, 1)], ["bash", "bash"], opId);
    expect(log.filter((l) => l.startsWith("start"))).toEqual(["start 1"]);
    expect(again.text[1]).toMatch(/Not run/);
  });

  it("one that ends in the call holds nothing back", async () => {
    const log: string[] = [];
    const r = await step([shell(log, 50)], ["bash", "bash"]);
    expect(log).toEqual(["start 1", "end 1", "start 2", "end 2"]);
    expect(r.text).toEqual([expect.stringContaining("ended"), expect.stringContaining("ended")]);
  });

  it("where a provider runs the calls itself, one at a time: none is begun until the message was read", async () => {
    const log: string[] = [];
    const tool = shell(log, 600);
    const call = async () => String((await executeToolCalls([{ id: `mcp-${++n}`, name: "bash", arguments: JSON.stringify({ command: `make part-${n}` }) }], new Map([["bash", tool]]), { evaluate: () => ({ allowed: true }) } as never, withStubTools(["bash"]) as never, undefined, undefined, undefined, CHAT, undefined, undefined, undefined, undefined, undefined, "local"))[0].content);
    setTimeout(() => { pushInject(CHAT, "stop that", "i9", undefined, undefined, true); sendNow(CHAT); }, 200);
    expect(await call()).toContain("still running");
    expect(await call()).toMatch(/Not run: the user wanted their message read/);
    drainInjects(CHAT);
    expect(await call()).toContain("ended");
    expect(log.filter((l) => l.startsWith("start"))).toEqual(["start 1", "start 2"]);
  });
});
