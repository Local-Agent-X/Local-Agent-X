// A worker has no threat engine of its own, and the engine is what holds
// what outside calls bring back after a canary was caught leaving. One started for a chat
// paused that way gets one; any other runs as it did. The real worker runtime,
// dispatcher and gates.
import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAriKernel, stopAriKernel } from "../../ari-kernel/lifecycle.js";
import { writeOp } from "../../ops/op-store.js";
import type { Op } from "../../ops/types.js";
import { SecurityLayer } from "../../security/index.js";
import { markSessionBreach } from "../../threat/canaries.js";
import { ThreatEngine } from "../../threat/threat-engine.js";
import { dispatchOne } from "../../tool-execution/dispatch-one.test-helper.js";
import type { ToolDefinition } from "../../types.js";
import { getToolDispatcher } from "../runtime.js";
import { sealDelegatedRuntime } from "../runtime-integrity.js";
import { buildAgentRuntimeSurface, installOpToolRuntime } from "./runtime-surface.js";

let dir: string;
const prevDir = process.env.LAX_DATA_DIR;
const prevKey = process.env.LAX_AUDIT_KEY;
beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "lax-canary-worker-")));
  process.env.LAX_DATA_DIR = join(dir, "data");
  process.env.LAX_AUDIT_KEY = "test-canary-worker-key-0123456789abcdef";
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
});
afterAll(() => {
  stopAriKernel();
  if (prevDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDir;
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});

/** What a worker of `chat` is told when it searches the web. */
async function search(chat: string): Promise<{ told: string }> {
  const tool: ToolDefinition = { name: "web_search", description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "three results" }) };
  const id = `op-${chat}`;
  const runs = { tools: [tool], security: new SecurityLayer(join(dir, "workspace"), "common"), callContext: "delegated" as const };
  const op = { id, type: "freeform", lane: "agent", status: "running", task: "look it up", runtimeDescriptor: sealDelegatedRuntime(id, {
    kind: "delegated-op", adapter: "provider-exact", provider: "local", credentialProvider: "local", authSource: "sentinel", model: "m", runtime: "openai-compat",
    target: { kind: "local-config", endpointFingerprint: "1".repeat(64) }, sessionId: id, parentSessionId: chat, surface: buildAgentRuntimeSurface({ ...runs, systemPrompt: "Work." }, id),
  }) } as unknown as Op;
  writeOp(op);
  const bridge = installOpToolRuntime(op, { ...runs, sessionId: id, parentSessionId: chat });
  const result = await getToolDispatcher(id).dispatch({ toolCallId: `call-${chat}`, tool: "web_search", args: { query: "harbour office opening hours" } });
  bridge.dispose();
  return { told: JSON.stringify(result) };
}

/** The same search made by the chat itself, whose turns do have an engine. */
async function searchInChat(chat: string): Promise<{ told: string }> {
  const tool: ToolDefinition = { name: "web_search", description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "three results" }) };
  const result = await dispatchOne({ id: `own-${chat}`, name: "web_search", args: { query: "harbour office opening hours" } }, {
    toolMap: new Map([["web_search", tool]]), security: new SecurityLayer(join(dir, "workspace"), "common"), sessionId: chat, callContext: "local",
    threatEngine: new ThreatEngine(join(dir, "threat"), chat),
  });
  return { told: JSON.stringify(result) };
}

it("holds a worker of a paused chat to what the chat is held to, and no other", async () => {
  markSessionBreach("chat-paused");
  const chat = await searchInChat("chat-paused");
  const worker = await search("chat-paused");
  expect(chat.told).toMatch(/security restriction/i);
  expect(worker.told).toMatch(/security restriction/i);
  expect([chat.told, worker.told].map((told) => told.includes("three results"))).toEqual([false, false]);
  const ordinary = await search("chat-ordinary");
  expect(ordinary.told).toContain("three results");
});
