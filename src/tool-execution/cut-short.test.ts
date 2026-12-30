// Send now, for the tool calls of a step, through the real batch runner every
// provider's calls go through (chat-tool-dispatcher.ts).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { interruptStep } from "../agent-loop/step-interrupt.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { makeChatToolDispatcher } from "../canonical-loop/index.js";
import { isCommittingCall } from "../committing-tool-check.js";
import { writeOp } from "../ops/op-store.js";
import { holdForSendNow } from "../tools/shell-handoff.js";
import { isReadOnlyCall, policyRowOf, toolsWhere } from "../tool-registry.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { cutShortOf, waitUnlessSentNow } from "./cut-short.js";
import { _setSideEffectJournalHookForTests } from "./side-effect-journal.js";
import { withStubTools } from "./stub-tool-policy.test-helper.js";

const CHAT = "chat-cut-short";
let n = 0;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tool(name: string, ran: string[], run: (signal?: AbortSignal) => Promise<ToolResult>, more: object = {}): ToolDefinition {
  return { name, description: "", parameters: { type: "object", properties: {} }, ...more, execute: (_a: unknown, signal?: AbortSignal) => { ran.push(name); return run(signal); } } as unknown as ToolDefinition;
}
/** Deaf to its signal: it ends only much later. */
const slow = (ms = 4000) => async (): Promise<ToolResult> => { await wait(ms); return { content: "finished by itself" }; };

async function step(tools: ToolDefinition[], opts: { opId?: string; at?: number; calls?: string[]; ids?: string[] } = {}) {
  const opId = opts.opId ?? `op-cut-${process.pid}-${++n}`;
  const dispatcher = makeChatToolDispatcher({ tools, sessionId: CHAT, opId, callContext: "local", toolPolicy: withStubTools(tools.map((t) => t.name)) } as never);
  let mustFinish: string[] | undefined;
  if (opts.at !== undefined) setTimeout(() => { mustFinish = interruptStep(CHAT); }, opts.at);
  const t0 = Date.now();
  const calls = (opts.calls ?? tools.map((t) => t.name)).map((name, i) => ({ toolCallId: opts.ids?.[i] ?? `${opId}-${i}`, tool: name, args: {} }));
  const results = await dispatcher.dispatchBatch!(calls as never);
  return { opId, ms: Date.now() - t0, mustFinish, ids: results.map((r) => r.toolCallId), status: results.map((r) => r.status), text: results.map((r) => String(r.result)), asked: calls.map((c) => c.toolCallId) };
}

describe("Send now while calls run", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));
  afterEach(() => { interruptStep(CHAT); });

  it("ends a search and a wait at once, though the tool does not heed it, and tells the model why", async () => {
    for (const [name, says] of [["web_search", /nothing was changed/], ["op_wait", /keeps running/]] as const) {
      const r = await step([tool(name, [], slow())], { at: 300 });
      expect(r.ms).toBeLessThan(2500);
      expect(r.mustFinish).toEqual([]);
      expect(r.status).toEqual(["cancelled"]);
      expect(r.text[0]).toMatch(/Cut short: the user wanted their message read now/);
      expect(r.text[0]).toMatch(says);
      expect(r.text[0]).toMatch(/may be made again/);
    }
  });

  it("lets a call finish that nothing is known of, and says it by its row's words for people, never by its own name", async () => {
    for (const [name, words] of [["send_the_parcel", ""], ["write", "Create or overwrite a file"]]) {
      const r = await step([tool(name, [], slow(900))], { at: 200 });
      expect(r.mustFinish).toEqual([words]);
      expect(r.text[0]).toContain("finished by itself");
    }
  });

  it("cuts what is safe of several at once, waits for the rest, and begins no more: one result each, in order", async () => {
    const ran: string[] = [];
    const conc = { concurrencySafe: true };
    const r = await step([
      tool("web_search", ran, slow(), conc), tool("order_lunch", ran, slow(1200), conc), tool("post_letter", ran, slow(1200)),
    ], { at: 300 });
    expect(ran.sort()).toEqual(["order_lunch", "web_search"]);
    expect(r.mustFinish).toEqual([""]);
    expect(r.ids).toEqual(r.asked);
    expect(r.status).toEqual(["cancelled", "ok", "cancelled"]);
    expect(r.text[1]).toContain("finished by itself");
    expect(r.text[2]).toMatch(/Not run:.*nothing was done/);
    expect(r.ms).toBeLessThan(3000);
  });

  it("is not a Stop: the next step's calls run", async () => {
    await step([tool("web_search", [], slow())], { at: 200 });
    const r = await step([tool("web_search", [], async () => ({ content: "found" }))]);
    expect(r.text[0]).toContain("found");
  });

  it("does not touch the calls of a worker of the same chat", async () => {
    const opId = `op-cut-worker-${process.pid}`;
    writeOp({ id: opId, type: "freeform", task: "t", lane: "background", status: "running", sessionId: CHAT, ownerId: "local-user", visibility: "private", attemptCount: 0, createdAt: new Date().toISOString() } as never);
    const r = await step([tool("web_search", [], slow(900))], { opId, at: 200 });
    expect(r.mustFinish).toEqual([]);
    expect(r.text[0]).toContain("finished by itself");
  });

  // A worker is started inside the call that waits for it, and runs in its
  // async context: its commands are its own, never the chat's to move or drop.
  for (const [when, shellMs] of [["runs", 1500], ["has ended", 50]] as const) {
    it(`ends the wait for a worker whose own command ${when}, and leaves the command alone`, async () => {
      let workerMoved = false;
      const opId = `op-cut-inner-${process.pid}-${++n}`;
      writeOp({ id: opId, type: "freeform", task: "t", lane: "background", status: "running", sessionId: opId, ownerId: "local-user", visibility: "private", attemptCount: 0, createdAt: new Date().toISOString() } as never);
      const command = tool("bash", [], async () => {
        const hold = holdForSendNow(`agent-${opId}`, { timeoutMs: 60_000 });
        hold.signal!.addEventListener("abort", () => { workerMoved = true; });
        await wait(shellMs);
        hold.release();
        return { content: "built" };
      });
      const submit = tool("op_submit", [], async () => {
        const worker = step([command], { opId }).then(() => wait(1500));
        return { content: await waitUnlessSentNow(worker) ? "waited to the end" : "stopped waiting" };
      });
      const r = await step([submit], { at: 600 });
      expect(r.mustFinish).toEqual([]);
      expect(r.text[0]).toContain("stopped waiting");
      expect(r.ms).toBeLessThan(1400);
      await wait(1000);
      expect(workerMoved).toBe(false);
    });
  }

  it("ends every wait a call has going", async () => {
    const both = tool("op_submit", [], async () => {
      const ended = await Promise.all([waitUnlessSentNow(wait(3000)), waitUnlessSentNow(wait(3000)), waitUnlessSentNow(wait(20))]);
      return { content: ended.map((e) => (e ? "done" : "ended")).join(",") };
    });
    const r = await step([both], { at: 300 });
    expect(r.text[0]).toContain("ended,ended,done");
    expect(r.ms).toBeLessThan(2000);
  });

  it("ends the wait of a shell command, which goes on, and does not call it unfinished", async () => {
    const shell = tool("bash", [], async () => {
      const hold = holdForSendNow(CHAT);
      const moved = await Promise.race([new Promise((r) => hold.signal!.addEventListener("abort", () => r("moved"))), wait(4000)]);
      hold.release();
      return { content: String(moved) };
    });
    const r = await step([{ ...shell, parameters: { type: "object", properties: {} } }], { at: 300 });
    if (r.status[0] === "ok") { expect(r.text[0]).toContain("moved"); expect(r.mustFinish).toEqual([]); }
    else throw new Error(`bash did not run here: ${r.text[0]}`);
  });

  // A crash between a call and the end of its step: the step is made again, and
  // what it had already done must not be called "nothing was done".
  it("after a restart, says of a call that had run what it did, and of one that had stopped halfway that nobody knows", async () => {
    const ran: string[] = [];
    const mail = tool("post_letter", ran, async () => ({ content: "SENT" }));
    const first = await step([mail], { calls: ["post_letter"] });
    _setSideEffectJournalHookForTests((phase, entry) => { if (phase === "effect_returned" && entry.toolCallId.endsWith("-1")) throw new Error("crash"); });
    await step([mail], { opId: first.opId, calls: ["post_letter", "post_letter"] });
    _setSideEffectJournalHookForTests();
    expect(ran).toHaveLength(2);
    const op = first.opId;
    const search = tool("web_search", ran, slow());
    const again = await step([search, mail], { opId: op, at: 200, calls: ["web_search", "post_letter", "post_letter"], ids: [`${op}-x`, `${op}-0`, `${op}-1`] });
    expect(again.text[0]).toMatch(/Cut short/);
    expect(again.text[1]).toContain("SENT");
    expect(again.text[2]).toMatch(/ambiguous/);
    expect(again.text[2]).not.toMatch(/nothing was done/);
    expect(ran.filter((name) => name === "post_letter")).toHaveLength(2);
  });

  it("a restart gives the model the same result again and does not run the call", async () => {
    const ran: string[] = [];
    const first = await step([tool("web_search", ran, slow())], { at: 200 });
    const again = await step([tool("web_search", ran, async () => ({ content: "found" }))], { opId: first.opId });
    expect(again.text).toEqual(first.text);
    expect(again.status).toEqual(["cancelled"]);
    expect(ran).toEqual(["web_search"]);
  });
});

describe("which calls may be cut short", () => {
  it("only reads that commit nothing and deliver nothing declare it", () => {
    const declared = toolsWhere((row) => row.cutShort !== undefined);
    expect(declared.length).toBeGreaterThan(10);
    const wrong = declared.filter((name) => {
      const row = policyRowOf(name)!;
      const delivers = (row.destination ?? []).some((d) => d.to !== "site" && d.to !== "service");
      return !isReadOnlyCall(name, {}) || isCommittingCall(name, {}) || delivers || row.capabilities.includes("shell")
        || row.memoryWrite || row.writesFiles || row.asksUser || row.changesApp || row.schedulesWork || row.startsBuild || row.publish || row.stepListOnly;
    });
    expect(wrong).toEqual([]);
  });

  it("not one that is paid for each time it is made: ended and made again, it would be paid for twice", () => {
    vi.stubEnv("BRAVE_API_KEY", "");
    for (const name of ["web_search", "image_search"]) expect(cutShortOf(name, {})).toBe("read");
    vi.stubEnv("BRAVE_API_KEY", "a key");
    for (const name of ["web_search", "image_search"]) expect(cutShortOf(name, {})).toBeUndefined();
    expect(cutShortOf("web_fetch", {})).toBe("read");
    vi.unstubAllEnvs();
  });

  it("every tool that uses a service's key says so on its row", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "tools");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((p) => p.endsWith(".ts") && !p.endsWith(".test.ts"));
    const found = files.flatMap((p) => {
      const text = readFileSync(join(root, p), "utf8");
      const keys = [...text.matchAll(/resolveServiceKey\("(\w+)"\)/g)].map((m) => m[1]);
      return keys.length === 0 ? [] : [...text.matchAll(/\bname: "(\w+)"/g)].map((m) => m[1]).filter((name) => policyRowOf(name)).map((name) => ({ name, key: keys[0] }));
    });
    expect(found.map((t) => t.name).sort()).toEqual(expect.arrayContaining(["image_search", "web_search"]));
    expect(found.filter((t) => policyRowOf(t.name)!.paidWithKey !== t.key)).toEqual([]);
  });

  it("never one that sends, writes, buys, asks or hands work on, whatever its risk says", () => {
    for (const name of ["bash", "write", "edit", "delete_file", "http_request", "email_send", "browser", "computer", "send_file", "notify_user", "leave_note", "ask_agent", "ask_user", "agent_spawn", "op_submit", "generate_image", "sql_query", "a_tool_without_a_row", "mcp__shop__checkout"]) {
      expect([name, cutShortOf(name, {})]).toEqual([name, undefined]);
    }
  });
});
