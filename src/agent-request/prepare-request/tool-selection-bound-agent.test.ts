/**
 * A personal agent's standing chat (session/agent-binding.ts) starts every
 * message with all of that agent's tools, the same set each time, never the
 * per-message keyword filter and index picks. An ordinary chat still selects
 * per message.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../../types.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-bound-agent-tools-"));

const { selectTools } = await import("./tool-selection.js");
const { _resetSessionToolsForTests } = await import("./session-tool-memory.js");
const { _setToolRAGForTests } = await import("../../tools/tool-rag.js");
const { applyAudiences } = await import("../../tools/audience-map.js");
const { agentBindings, setBoundAgentSource } = await import("../../session/agent-binding.js");
const { filterToolsForSession } = await import("../../routes/chat/run-chat-turn/prepare-and-route.js");

const STEVES = ["memory_search", "web_search", "web_fetch", "tool_search", "update_plan"];
const CHAT = "chat-steve";

function tool(name: string): ToolDefinition {
  return { name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) };
}

function catalog(): ToolDefinition[] {
  const all = [...STEVES, "email_send", "browser", "bash", "http_request", "memory_save"].map(tool);
  applyAudiences(all);
  return all;
}

const names = (ts: ToolDefinition[]) => ts.map((t) => t.name).sort();

/** What goes on the wire: the selection, then the session's fence (run-chat-turn/orchestrator.ts). */
async function turn(message: string, sessionId: string) {
  const selected = (await selectTools({
    message, sessionId, channel: "web", mode: "chat", allAgentTools: catalog(), bridgeTools: [],
    resolvedProvider: "anthropic", resolvedModel: "claude-opus-5-5",
  })).tools;
  return filterToolsForSession(selected, sessionId);
}

beforeEach(() => {
  _resetSessionToolsForTests();
  agentBindings().set(CHAT, "tpl-steve");
  setBoundAgentSource({
    toolRefusal: (agentId, name) => (agentId === "tpl-steve" && STEVES.includes(name) ? undefined : `"${name}" is not one of this agent's tools`),
    secretRefusal: () => undefined, connectors: () => [], freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }), label: () => undefined, identity: () => undefined,
  });
  // An index that would add the email tool on an email message.
  _setToolRAGForTests({ isReady: true, select: async (m: string, all: ToolDefinition[]) => all.filter((t) => m.includes("email") && t.name === "email_send") } as never);
});

afterEach(() => {
  agentBindings().clearAgent("tpl-steve");
  setBoundAgentSource(null);
});

describe("selectTools — a personal agent's standing chat", () => {
  it("loads every tool the agent holds, whatever the message says", async () => {
    expect(names(await turn("hi", CHAT))).toEqual([...STEVES].sort());
    expect(names(await turn("send an email to bob and run a command", CHAT))).toEqual([...STEVES].sort());
  });

  it("never carries a tool the agent does not hold, even one the message asks for", async () => {
    const tools = names(await turn("send an email to bob", CHAT));
    for (const name of ["email_send", "browser", "bash", "http_request", "memory_save"]) expect(tools, name).not.toContain(name);
  });

  it("leaves an ordinary chat selecting per message", async () => {
    expect(names(await turn("send an email to bob", "chat-ordinary"))).toContain("email_send");
  });
});
