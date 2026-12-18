/**
 * A drive chat (drive-mode/, the chat the desktop's orb opens) carries the
 * desktop tools from its first message, whatever the message says and on every
 * tier. Without them "open my calculator" said to the orb reached an ordinary
 * chat with `computer` behind tool_search: the model answered in words and
 * never touched the screen (live, 2026-12-18).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../../types.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-drive-tools-"));

const { selectTools } = await import("./tool-selection.js");
const { _resetSessionToolsForTests } = await import("./session-tool-memory.js");
const { _setToolRAGForTests } = await import("../../tools/tool-rag.js");
const { applyAudiences } = await import("../../tools/audience-map.js");

function tool(name: string): ToolDefinition {
  return { name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) };
}

function catalog(): ToolDefinition[] {
  const all = ["read", "write", "bash", "web_search", "memory_search", "browser", "tool_search", "computer", "screen_capture", "android"].map(tool);
  applyAudiences(all);
  return all;
}

const names = (ts: ToolDefinition[]) => ts.map((t) => t.name);
async function turn(message: string, sessionId: string, provider = "anthropic", model = "claude-opus-5-5") {
  return names((await selectTools({
    message, sessionId, channel: "web", mode: "chat", allAgentTools: catalog(), bridgeTools: [],
    resolvedProvider: provider, resolvedModel: model,
  })).tools);
}

beforeEach(() => {
  _resetSessionToolsForTests();
  _setToolRAGForTests({ isReady: true, select: async () => [] } as never);
});

describe("selectTools — a drive chat", () => {
  it("has computer and screen_capture on a message that names neither", async () => {
    const picked = await turn("open my calculator", "drive-1797565234438");
    expect(picked).toEqual(expect.arrayContaining(["computer", "screen_capture"]));
  });

  it("on a local model's tier as well, through the tier's shrink", async () => {
    const picked = await turn("left", "drive-1797565234439", "local", "qwen4:35b-a3b-q4_K_M");
    expect(picked).toEqual(expect.arrayContaining(["computer", "screen_capture"]));
  });

  it("an ordinary chat saying the same thing does not get them up front", async () => {
    const picked = await turn("open my calculator", "chat-abc");
    expect(picked).not.toContain("computer");
  });
});
