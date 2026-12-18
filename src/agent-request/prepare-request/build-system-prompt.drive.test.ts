/**
 * A drive chat's system prompt (drive-mode/): the rules and the drive brief,
 * no list of tools it could search for, since it holds `computer` alone; and
 * the provider's own riders still reach it, for every provider.
 */
import { describe, expect, it } from "vitest";
import { buildSystemPromptWithTelemetry, type BuildSystemPromptInput } from "./build-system-prompt.js";
import type { ToolDefinition } from "../../types.js";

function tool(name: string): ToolDefinition {
  return { name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) };
}

const computer = tool("computer");
const catalog = [computer, tool("bash"), tool("web_search"), tool("memory_search"), tool("tool_search")];

function inputFor(sessionId: string, provider: string, model: string): BuildSystemPromptInput {
  return {
    message: "open my calculator", channel: "web", sessionId,
    config: { systemPrompt: "Base prompt." } as BuildSystemPromptInput["config"],
    memoryIndex: {} as BuildSystemPromptInput["memoryIndex"],
    integrations: { getAgentContext: () => "" } as BuildSystemPromptInput["integrations"],
    allAgentTools: catalog, loadedTools: [computer],
    resolvedProvider: provider, resolvedModel: model,
    contextBlock: "", relevantMemories: "", smartContext: "", memoryContext: "",
    memoryNotifications: [], memoryCurateBlock: "",
  };
}

const PROVIDERS = [["anthropic", "claude-opus-5-5"], ["codex", "gpt-5.6"], ["xai", "grok-5"], ["openai", "gpt-5.6"], ["gemini", "gemini-4-pro"], ["local", "qwen4:35b-a3b-q4_K_M"]] as const;

describe("a drive chat's system prompt", () => {
  it("names no tool it could search for, and is a fraction of an ordinary chat's", async () => {
    const drive = await buildSystemPromptWithTelemetry(inputFor(`drive-${Date.now()}`, "anthropic", "claude-opus-5-5"));
    const chat = await buildSystemPromptWithTelemetry(inputFor(`chat-${Date.now()}`, "anthropic", "claude-opus-5-5"));
    expect(drive.prompt).toContain("## Drive mode");
    expect(drive.prompt).not.toContain("- web_search:");
    expect(chat.prompt).toContain("- web_search:");
    expect(drive.prompt.length).toBeLessThan(chat.prompt.length / 2);
  });

  it("keeps each provider's riders", async () => {
    for (const [provider, model] of PROVIDERS) {
      const drive = await buildSystemPromptWithTelemetry(inputFor(`drive-${provider}`, provider, model));
      const chat = await buildSystemPromptWithTelemetry(inputFor(`chat-${provider}`, provider, model));
      const riders = (r: typeof drive) => r.renderedSections.filter((s) => /rider|provider-hint|file-access/.test(s.id)).map((s) => s.id);
      expect(riders(drive), provider).toEqual(riders(chat));
    }
  });
});
