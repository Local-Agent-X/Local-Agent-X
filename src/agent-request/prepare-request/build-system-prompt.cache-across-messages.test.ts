import { describe, expect, it, vi } from "vitest";

let catalogText = "## Project Catalog\n- garden\n";
vi.mock("../../memory/project-catalog.js", () => ({ getProjectCatalogSection: () => catalogText }));

import { buildSystemPromptWithTelemetry, type BuildSystemPromptInput } from "./build-system-prompt.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";

const tool = (name: string) =>
  ({ name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) }) as unknown as BuildSystemPromptInput["allAgentTools"][number];
const catalog = ["read", "write", "calendar_add", "email_send"].map(tool);

function message(provider: string, loaded: string[], apis: string): BuildSystemPromptInput {
  return {
    channel: "web",
    message: "hello",
    sessionId: `cache-${provider}`,
    config: { systemPrompt: "Base prompt." } as BuildSystemPromptInput["config"],
    memoryIndex: { memoryDir: "/mem" } as unknown as BuildSystemPromptInput["memoryIndex"],
    integrations: { getAgentContext: () => apis } as unknown as BuildSystemPromptInput["integrations"],
    allAgentTools: catalog,
    loadedTools: catalog.filter((t) => loaded.includes(t.name)),
    resolvedProvider: provider,
    resolvedModel: "test-model",
    contextBlock: "",
    relevantMemories: "",
    smartContext: "",
    memoryContext: "",
    memoryNotifications: [],
    memoryCurateBlock: "",
  };
}

// The static sections are the prompt-cache prefix on every lane: a local
// runtime re-reads tools and history after the first changed byte, and the
// cloud lanes cache by prefix too. A tool_search load, a `remember` that adds a
// project and a new connector each moved them before 2026-12-07.
describe("the static prompt across a chat's messages", () => {
  it.each(PROVIDER_IDS)("%s: keeps every static byte through a tool load, a new project and a new connector", async (provider) => {
    catalogText = "## Project Catalog\n- garden\n";
    const first = await buildSystemPromptWithTelemetry(message(provider, ["read"], "## Connected APIs\n- gmail\n"));
    catalogText = "## Project Catalog\n- garden\n- bakery\n";
    const later = await buildSystemPromptWithTelemetry(message(provider, ["read", "calendar_add"], "## Connected APIs\n- gmail\n- github\n"));

    const statics = (r: typeof first) => r.renderedSections.filter((s) => s.type === "static").map((s) => `${s.id}\n${s.text}`).join("\n");
    expect(statics(later)).toBe(statics(first));
    for (const id of ["tool-guidance", "project-catalog", "integrations"]) {
      expect(first.renderedSections.some((s) => s.id === id)).toBe(true);
    }
    const since = later.renderedSections.find((s) => s.id === "catalog-since")?.text ?? "";
    expect(since).toContain("- bakery");
    expect(since).toContain("- github");
  });
});
