// A personal agent's standing chat says who the agent is, in a static section
// that is never shed. Every other chat's prompt has no such section.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { BuildSystemPromptInput } from "./build-system-prompt.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-personal-agent-prompt-"));

vi.mock("../../memory/project-docs/full-text.js", () => ({ projectDocumentsSection: () => "" }));

const { buildSystemPromptWithTelemetry } = await import("./build-system-prompt.js");
const { agentBindings, setBoundAgentSource } = await import("../../session/agent-binding.js");

const CHAT = "chat-steve";

const askedFor: Array<ReadonlySet<string> | undefined> = [];

const input = (sessionId: string): BuildSystemPromptInput => ({
  message: "hi there",
  channel: "web" as const,
  sessionId,
  config: { systemPrompt: "Base prompt." } as BuildSystemPromptInput["config"],
  memoryIndex: {} as BuildSystemPromptInput["memoryIndex"],
  integrations: { getAgentContext: (opts: { onlyConnectors?: ReadonlySet<string> } = {}) => { askedFor.push(opts.onlyConnectors); return ""; } } as BuildSystemPromptInput["integrations"],
  allAgentTools: [],
  resolvedProvider: "anthropic",
  resolvedModel: "claude-opus-5-5",
  contextBlock: "",
  relevantMemories: "",
  smartContext: "",
  memoryContext: "",
  memoryNotifications: [],
  memoryCurateBlock: "",
});

beforeEach(() => {
  agentBindings().set(CHAT, "tpl-steve");
  askedFor.length = 0;
  setBoundAgentSource({
    toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => ["integration:email"],
    freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }), label: () => undefined, identity: (agentId) => (agentId === "tpl-steve" ? "You are Steve, one of the user's personal agents." : undefined),
  });
});

afterEach(() => {
  agentBindings().clearAgent("tpl-steve");
  setBoundAgentSource(null);
});

describe("the personal agent section of the system prompt", () => {
  it("says who the agent is in its standing chat, in a static section that is never shed", async () => {
    const result = await buildSystemPromptWithTelemetry(input(CHAT));
    expect(result.prompt).toContain("You are Steve, one of the user's personal agents.");
    expect(result.renderedSections.find((s) => s.id === "personal-agent")).toMatchObject({ type: "static", policy: "required", priority: "identity" });
  });

  it("is in no other chat's prompt", async () => {
    const result = await buildSystemPromptWithTelemetry(input("chat-ordinary"));
    expect(result.renderedSections.some((s) => s.id === "personal-agent")).toBe(false);
  });

  it("is told about the connectors switched on for the agent only, where any other chat is told about all of them", async () => {
    await buildSystemPromptWithTelemetry(input(CHAT));
    expect([...askedFor.at(-1)!]).toEqual(["integration:email"]);
    await buildSystemPromptWithTelemetry(input("chat-ordinary"));
    expect(askedFor.at(-1)).toBeUndefined();
  });

  it("is the same bytes on the next message, so the cached prefix holds", async () => {
    const first = await buildSystemPromptWithTelemetry(input(CHAT));
    const second = await buildSystemPromptWithTelemetry({ ...input(CHAT), message: "and another thing" });
    const text = (r: typeof first) => r.renderedSections.find((s) => s.id === "personal-agent")?.text;
    expect(text(second)).toBe(text(first));
  });
});
