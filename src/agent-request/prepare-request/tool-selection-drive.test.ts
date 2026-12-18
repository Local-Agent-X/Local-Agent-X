/**
 * A drive chat (drive-mode/, the chat the desktop's orb opens) carries
 * `computer` and the orb's `voice_visual`, nothing else, whatever the message
 * says and on every tier; `voice_visual` only while visuals are on.
 * With an ordinary chat's set, "open my calculator" said to the orb opened it
 * through the shell, twice, and checked with screen_capture three times
 * (live, 2026-12-18).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../../types.js";

const visuals = vi.hoisted(() => ({ on: true }));
vi.mock("../../voice/voice-visual-tool.js", () => ({ voiceVisualsEnabled: async () => visuals.on }));

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-drive-tools-"));

const { selectTools } = await import("./tool-selection.js");
const { _resetSessionToolsForTests } = await import("./session-tool-memory.js");
const { _setToolRAGForTests } = await import("../../tools/tool-rag.js");
const { applyAudiences } = await import("../../tools/audience-map.js");
const { noteMessageSurface, resetTurnSurfaces, startTurnSurface, DRIVE_ORB_SURFACE } = await import("../../drive-mode/turn-surface.js");

function tool(name: string): ToolDefinition {
  return { name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) };
}

function catalog(): ToolDefinition[] {
  const all = ["read", "write", "bash", "web_search", "memory_search", "browser", "tool_search", "computer", "screen_capture", "android", "voice_visual"].map(tool);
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

const DRIVE = ["computer", "voice_visual"];

beforeEach(() => {
  visuals.on = true;
  resetTurnSurfaces();
  _resetSessionToolsForTests();
  _setToolRAGForTests({ isReady: true, select: async () => [] } as never);
});

describe("selectTools — a drive chat", () => {
  it("has computer and the orb's tool only, on a message that names others or not", async () => {
    expect(await turn("open my calculator", "drive-1797565234438")).toEqual(DRIVE);
    expect(await turn("run this shell command and search the web", "drive-1797565234438")).toEqual(DRIVE);
  });

  it("without the orb's tool while the user has visuals off", async () => {
    visuals.on = false;
    expect(await turn("show me a heart", "drive-1797565234438")).toEqual(["computer"]);
  });

  it("on every provider and tier the same", async () => {
    for (const [provider, model] of [["anthropic", "claude-opus-5-5"], ["codex", "gpt-5.6"], ["xai", "grok-5"], ["gemini", "gemini-4-pro"], ["local", "qwen4:35b-a3b-q4_K_M"], ["local", "gemma3:12b"]]) {
      expect(await turn("left", `drive-${provider}-${model}`, provider, model), `${provider} ${model}`).toEqual(DRIVE);
    }
  });

  it("an ordinary chat saying the same thing does not get them up front", async () => {
    const picked = await turn("open my calculator", "chat-abc");
    expect(picked).not.toContain("computer");
  });

  it("typed in Agent X's window it is an ordinary chat, with the browser, on every provider", async () => {
    // Live, 2026-12-18: "look at the in app browser and fix it", typed in the
    // drive chat's thread in Agent X's window, got computer alone, and the
    // model said it could not click Agent X's own browser.
    const providers = [["anthropic", "claude-opus-5-5"], ["codex", "gpt-5.6"], ["xai", "grok-5"], ["gemini", "gemini-4-pro"], ["local", "qwen4:35b-a3b-q4_K_M"]];
    for (const [provider, model] of providers) {
      const sid = `drive-typed-${provider}`;
      noteMessageSurface(sid, undefined);
      startTurnSurface(sid);
      const typed = await turn("look at the in app browser and fix it", sid, provider, model);
      expect(typed, `${provider} typed`).toContain("browser");
      expect(typed, `${provider} typed`).not.toEqual(DRIVE);
      // Spoken to from the orb again, the next turn is a drive turn.
      noteMessageSurface(sid, DRIVE_ORB_SURFACE);
      startTurnSurface(sid);
      expect(await turn("left", sid, provider, model), `${provider} spoken`).toEqual(DRIVE);
    }
  });
});
