/**
 * A code session holds the worker tools from its first call wherever the
 * model's workers can run side by side. A lead that had to find agent_spawn
 * through tool_search never handed work out: 0 of 4 builds of one full brief
 * on claude-fable-5-2 against 4 of 4 with it loaded (2026-12-21). The owner's
 * rule is that a model-path change lands for every provider (AGENTS.md), so
 * every provider is listed here with what its code session gets, and a new one
 * fails this test until it is placed.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../../types.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";

const data = mkdtempSync(join(tmpdir(), "lax-code-session-workers-"));
process.env.LAX_DATA_DIR = data;

/** The one model the local provider serves from Ollama's cloud in this file. */
const OLLAMA_CLOUD_MODEL = "qwen3-coder:480b-cloud";
vi.mock("../../ollama-cloud.js", () => ({ isCloudModel: (name: string) => name === OLLAMA_CLOUD_MODEL }));

const { selectTools } = await import("./tool-selection.js");
const { _resetSessionToolsForTests } = await import("./session-tool-memory.js");
const { applyAudiences } = await import("../../tools/audience-map.js");
const { ESSENTIAL_TOOLS_ORDER } = await import("../../tools/tier-tool-set.js");
const { profileFileName, USER_PROFILE_SUBDIR, _resetModelProfilesForTests } = await import("../../local-runtimes/model-profile.js");
const kits = await import("../../tools/tool-kits.js");
const { workersAtHand } = await import("./code-session-workers.js");
const { DELEGATING_PART, HANDING_OUT_PART, promptPartInMode } = await import("../../context/prompt-mode.js");

const KIT = kits.selectTools(kits.CODE_SESSION_KIT);
const WORKER_TOOLS = kits.selectTools(kits.CODE_SESSION_WORKER_TOOLS);

/** What each provider's code session gets, on a model that provider serves.
 *  `loaded`: the worker tools are in the first call's schema. `tool_search`:
 *  they stay one search away, for the reason given. */
const BY_PROVIDER: Record<ProviderId, { model: string; workerTools: "loaded" } | { model: string; workerTools: "tool_search"; why: string }> = {
  anthropic: { model: "claude-fable-5-2", workerTools: "loaded" },
  "anthropic-api": { model: "claude-opus-5-6", workerTools: "loaded" },
  codex: { model: "gpt-6.2-sol", workerTools: "loaded" },
  openai: { model: "gpt-5.6-sol", workerTools: "loaded" },
  xai: { model: "grok-4.7", workerTools: "loaded" },
  gemini: { model: "gemini-3-pro", workerTools: "loaded" },
  cerebras: { model: "llama-3.3-70b", workerTools: "loaded" },
  "ollama-cloud": { model: OLLAMA_CLOUD_MODEL, workerTools: "loaded" },
  // An endpoint the user configured: taken as a hosted one, like every other
  // default that reads the provider. A profile switches it off for a model
  // served from the user's own machine.
  custom: { model: "some-endpoint-model", workerTools: "loaded" },
  local: { model: "qwen3.6:27b", workerTools: "tool_search", why: "a local runtime runs its workers one at a time, so handing parts out buys no time" },
};

function tool(name: string): ToolDefinition {
  return { name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) };
}

/** The kit, the worker tools and every essential: what a provider's tool cap
 *  would refill a set from. */
function catalog(): ToolDefinition[] {
  const all = [...new Set([...KIT, ...WORKER_TOOLS, ...ESSENTIAL_TOOLS_ORDER, "email_send"])].map(tool);
  applyAudiences(all);
  return all;
}

async function codeSession(provider: string, model: string, sessionId = `code-${provider}-${model}`): Promise<string[]> {
  return (await selectTools({
    message: "build the game", sessionId, channel: "web", mode: "code", allAgentTools: catalog(), bridgeTools: [],
    resolvedProvider: provider, resolvedModel: model,
  })).tools.map((t) => t.name);
}

/** Which of a code session's two delegating parts its prompt carries, given the tools its request holds. */
async function delegatingPart(provider: string, model: string, held: string[], sessionId = `code-${provider}-${model}`, mode = "code"): Promise<string[]> {
  const atHand = await workersAtHand({ mode, sessionId, resolvedProvider: provider, resolvedModel: model, loadedTools: held.map(tool) });
  return [HANDING_OUT_PART, DELEGATING_PART].filter((slug) => promptPartInMode(slug, mode === "code" ? "code" : "chat", atHand));
}

function declare(modelId: string, body: Record<string, unknown>) {
  const dir = join(data, USER_PROFILE_SUBDIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, profileFileName(modelId)), JSON.stringify(body));
  _resetModelProfilesForTests();
}

beforeEach(() => _resetSessionToolsForTests());

describe("a code session's worker tools", () => {
  it("are start, check and read", () => {
    expect(WORKER_TOOLS).toEqual(["agent_spawn", "agent_status", "agent_output"]);
    for (const name of WORKER_TOOLS) expect(KIT, name).not.toContain(name);
  });

  it("are decided for every provider", () => {
    expect(Object.keys(BY_PROVIDER).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  for (const [provider, expected] of Object.entries(BY_PROVIDER)) {
    it(`${provider}: ${expected.workerTools === "loaded" ? "loaded from the first call" : `one tool_search away (${expected.why})`}`, async () => {
      const tools = await codeSession(provider, expected.model);
      for (const name of WORKER_TOOLS) {
        if (expected.workerTools === "loaded") expect(tools, name).toContain(name);
        else expect(tools, name).not.toContain(name);
      }
      // Beside the kit, never in place of it.
      for (const name of KIT) expect(tools, name).toContain(name);
    });
  }

  // The prompt follows the tools. One delegating text for every session told
  // a lead that held idle workers to do the work itself: a Grok lead read it
  // and wrote a whole game alone (2026-12-22).
  for (const [provider, expected] of Object.entries(BY_PROVIDER)) {
    it(`${provider}: its prompt carries the ${expected.workerTools === "loaded" ? "handing-out" : "short delegating"} part, and only that one`, async () => {
      const tools = await codeSession(provider, expected.model);
      expect(await delegatingPart(provider, expected.model, tools)).toEqual([expected.workerTools === "loaded" ? HANDING_OUT_PART : DELEGATING_PART]);
    });
  }

  it("a local model that found agent_spawn through tool_search keeps the short part: its workers still run one at a time", async () => {
    expect(await delegatingPart("local", "qwen3.6:27b", [...KIT, ...WORKER_TOOLS])).toEqual([DELEGATING_PART]);
  });

  it("an in-editor chat keeps the short part, and a chat carries neither", async () => {
    expect(await delegatingPart("anthropic", "claude-fable-5-2", KIT, "ide-app1")).toEqual([DELEGATING_PART]);
    expect(await delegatingPart("anthropic", "claude-fable-5-2", [...KIT, ...WORKER_TOOLS], "a-chat", "chat")).toEqual([]);
  });

  it("a model the local provider serves from Ollama's cloud has them: it is a hosted model", async () => {
    expect(await codeSession("local", OLLAMA_CLOUD_MODEL)).toEqual(expect.arrayContaining(WORKER_TOOLS));
  });

  it("an in-editor chat, which may not start workers, holds none of them", async () => {
    const ide = await codeSession("anthropic", "claude-fable-5-2", "ide-app1");
    for (const name of WORKER_TOOLS) expect(ide, name).not.toContain(name);
    for (const name of KIT) expect(ide, name).toContain(name);
  });

  it("stay loaded on every message of the session", async () => {
    const first = await codeSession("anthropic", "claude-fable-5-2", "same-session");
    const second = await codeSession("anthropic", "claude-fable-5-2", "same-session");
    expect(second).toEqual(first);
  });

  it("a model's profile switches them either way", async () => {
    declare("qwen3.6:27b", { workerToolsLoaded: true });
    declare("claude-opus-5-5", { workerToolsLoaded: false });
    expect(await codeSession("local", "qwen3.6:27b", "local-on")).toEqual(expect.arrayContaining(WORKER_TOOLS));
    const off = await codeSession("anthropic", "claude-opus-5-5", "cloud-off");
    for (const name of WORKER_TOOLS) expect(off, name).not.toContain(name);
  });
});
