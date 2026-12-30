// Barge-in through the real batch runner: the user's words, said while a
// Handler mode turn's actions run, stop the action under way and leave the
// rest undone; an ordinary chat's batch runs to the end. The batch runner is
// the one every provider's tool calls go through (chat-tool-dispatcher.ts),
// so this holds for Claude, Codex, the OpenAI-compatible endpoints, Gemini
// and Ollama alike.
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { executeToolCalls } from "../tool-execution/execute-tool.js";
import { withStubTools } from "../tool-execution/stub-tool-policy.test-helper.js";
import { _resetInjectQueues, pushInject } from "../agent-loop/inject-queue.js";
import { noteMessageSurface, resetTurnSurfaces, startTurnSurface } from "./turn-surface.js";
import { USER_SPOKE } from "../tools/input-driver.js";
import { NOT_DONE_TEXT } from "./barge-in.js";
import { getAuditHmacKey } from "../app-runtime/audit-signing.js";
import { currentProcessIncarnation } from "../persistence/process-incarnation.js";
import type { ToolDefinition, ToolResult } from "../types.js";

/** A slow action that stops at the signal, as the input driver does. */
function action(name: string, ran: string[], ms = 400): ToolDefinition {
  return {
    name,
    description: "",
    parameters: { type: "object", properties: {} },
    execute: async (_args: unknown, signal?: AbortSignal): Promise<ToolResult> => {
      ran.push(name);
      const stopped = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), ms);
        signal?.addEventListener("abort", () => { clearTimeout(t); resolve(true); }, { once: true });
      });
      if (!stopped) return { content: `${name} done` };
      return { content: signal?.reason === USER_SPOKE ? `${name} stopped: user spoke` : `${name} stopped`, isError: true };
    },
  } as unknown as ToolDefinition;
}

async function run(sessionId: string, ran: string[], speakAtMs?: number, signal?: AbortSignal, opId?: string, ids = ["1", "2", "3"]) {
  const toolMap = new Map(["click", "type", "press"].map((n) => [n, action(n, ran)] as const));
  if (speakAtMs !== undefined) setTimeout(() => pushInject(sessionId, "no, the other one"), speakAtMs);
  const t = Date.now();
  const msgs = await executeToolCalls(
    ["click", "type", "press"].map((name, i) => ({ id: ids[i], name, arguments: "{}" })),
    toolMap, undefined as never, withStubTools(toolMap.keys()), undefined, undefined, undefined, sessionId,
    undefined, signal, undefined, undefined, opId, "local",
  );
  return { elapsed: Date.now() - t, results: msgs.filter((m) => m.role === "tool").map((m) => String(m.content)) };
}

function driveTurn(sessionId: string): void {
  noteMessageSurface(sessionId, "drive-orb");
  startTurnSurface(sessionId);
}

describe("barge-in", () => {
  beforeAll(() => {
    // Once per process, a running app has read its own start time (the lock on
    // a stored operation needs it) and its audit key. Both are slow the first
    // time on Windows, which here would count against the first batch.
    currentProcessIncarnation();
    getAuditHmacKey();
  });
  afterEach(() => { _resetInjectQueues(); resetTurnSurfaces(); });

  it("in a Handler mode turn, words said mid-action stop it and leave the rest undone, with a result for each", async () => {
    driveTurn("drive-barge-1");
    const ran: string[] = [];
    const { elapsed, results } = await run("drive-barge-1", ran, 150);
    expect(ran).toEqual(["click"]);
    expect(results).toHaveLength(3);
    expect(results[0]).toContain("click stopped: user spoke");
    expect(results[1]).toContain(NOT_DONE_TEXT);
    expect(results[2]).toContain(NOT_DONE_TEXT);
    expect(elapsed).toBeLessThan(380);
  });

  it("words already waiting when the batch begins leave all of it undone", async () => {
    driveTurn("drive-barge-2");
    pushInject("drive-barge-2", "stop, wrong window");
    const ran: string[] = [];
    const { results } = await run("drive-barge-2", ran);
    expect(ran).toEqual([]);
    expect(results.every((r) => r.includes(NOT_DONE_TEXT))).toBe(true);
  });

  // A crash between a call and the end of its step: the step is made again.
  it("after a restart, a call that had run is told as run, not as left undone", async () => {
    const chat = "drive-barge-5", op = `op-barge-${process.pid}`, ran: string[] = [];
    const first = await run(chat, ran, undefined, undefined, op);
    expect(first.results.every((r) => r.includes("done"))).toBe(true);
    driveTurn(chat);
    pushInject(chat, "no, the other one");
    const again = await run(chat, ran, undefined, undefined, op, ["1", "2", "new"]);
    expect(ran).toEqual(["click", "type", "press"]);
    expect(again.results[0]).toContain("click done");
    expect(again.results[1]).toContain("type done");
    expect(again.results[2]).toContain(NOT_DONE_TEXT);
  });

  it("an ordinary chat's batch runs to the end however the user types", async () => {
    const ran: string[] = [];
    const { results } = await run("chat-barge-3", ran, 150);
    expect(ran).toEqual(["click", "type", "press"]);
    expect(results.map((r) => r.includes("done"))).toEqual([true, true, true]);
  });

  it("a stop of the turn is still a stop, not the user's words", async () => {
    driveTurn("drive-barge-4");
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 150);
    const ran: string[] = [];
    const { results } = await run("drive-barge-4", ran, undefined, stop.signal);
    expect(results[0]).toContain("click stopped");
    expect(results[0]).not.toContain("user spoke");
  });
});
