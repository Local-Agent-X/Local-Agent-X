/**
 * A local model whose profile routes tools per MISSION picks its tools on the
 * session's first message and keeps them: later messages ship byte-identical
 * tools unless the model loads one by name (tool_search).
 *
 * Why it matters on the local wire: the chat template renders the tool
 * schemas after the system text, so a set that changes 74→75→74 across
 * messages re-prefills the tools and the whole history at every arrival —
 * 30-37k tokens per user message, measured on qwen3.6:27b (EXP-12,
 * docs/harness/HARNESS_LOG.md). Per-message routing keeps today's behaviour.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, it, expect } from "vitest";
import type { ToolDefinition } from "../../types.js";

const data = mkdtempSync(join(tmpdir(), "lax-sticky-tools-"));
process.env.LAX_DATA_DIR = data;

const { selectTools } = await import("./tool-selection.js");
const { _resetSessionToolsForTests, rememberSessionTools } = await import("./session-tool-memory.js");
const { PROVIDER_IDS } = await import("../../providers/provider-ids.js");
const { _setToolRAGForTests } = await import("../../tools/tool-rag.js");
const { applyAudiences } = await import("../../tools/audience-map.js");
const { ESSENTIAL_TOOLS_ORDER } = await import("../../tools/tier-tool-set.js");
const { resolveModelProfile, profileFileName, USER_PROFILE_SUBDIR, _resetModelProfilesForTests, modelToolRouting } = await import("../../local-runtimes/model-profile.js");

function tool(name: string): ToolDefinition {
  return { name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) };
}

/** `crowded`: the medium tier's intent slots filled by tools ahead of
 *  tool_search, and forget's companion update_fact behind it, as in the real
 *  catalog, so the shrink appends both outside the cap in its own order. */
function catalog(crowded = false): ToolDefinition[] {
  const around = crowded ? ["edit_lines", "multi_edit", "tool_search", "update_fact"] : ["tool_search"];
  const names = new Set<string>([...ESSENTIAL_TOOLS_ORDER, ...around, "email_send", "calendar_add", "restore_file"]);
  const all = [...names].map(tool);
  applyAudiences(all);
  return all;
}

/** A profile for `id` cloned from the bundled 27B one, routing tools as asked. */
function declareProfile(id: string, toolRouting: "message" | "mission") {
  const { profileId: _i, profileHash: _h, source: _s, ...whole } = resolveModelProfile("qwen3.6:27b")!;
  const dir = join(data, USER_PROFILE_SUBDIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, profileFileName(id)), JSON.stringify({ ...whole, id, toolRouting }));
  _resetModelProfilesForTests();
}

/** An index that picks one extra tool per message, so per-message routing
 *  produces a DIFFERENT set for each message. */
const indexPickingByMessage = () => ({
  isReady: true,
  select: async (message: string, all: ToolDefinition[]) =>
    all.filter((t) => message.includes("email") ? t.name === "email_send" : message.includes("calendar") ? t.name === "calendar_add" : false),
});

const names = (ts: ToolDefinition[]) => ts.map((t) => t.name).sort();

async function turn(model: string, message: string, crowdedCatalog = false) {
  return (await selectTools({
    message, sessionId: `sticky-${model}`, channel: "web", allAgentTools: catalog(crowdedCatalog), bridgeTools: [],
    resolvedProvider: "local", resolvedModel: model,
  })).tools;
}

beforeEach(() => { _resetSessionToolsForTests(); _setToolRAGForTests(indexPickingByMessage()); });
afterEach(() => _setToolRAGForTests(null));

describe("tool routing per mission", () => {
  it("per-message routing re-picks: the second message's set drops the first's extra tool", async () => {
    declareProfile("permsg:27b", "message");
    const first = await turn("permsg:27b", "send an email");
    const second = await turn("permsg:27b", "add a calendar entry");
    expect(names(first)).toContain("email_send");
    expect(names(second)).toContain("calendar_add");
    expect(names(second)).not.toContain("email_send");
  });

  it("per-mission routing picks on the first message only: a later message's index pick does not join the set", async () => {
    declareProfile("mission:27b", "mission");
    const first = await turn("mission:27b", "send an email");
    const second = await turn("mission:27b", "add a calendar entry");
    expect(names(first)).toContain("email_send");
    expect(names(second)).not.toContain("calendar_add");
    // Byte-identical, not just the same names: descriptions are compacted
    // after the union so the wire bytes are a function of the set alone.
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("per-mission routing still takes a tool the session loaded by name (tool_search) on its next message", async () => {
    declareProfile("loaded:27b", "mission");
    const first = await turn("loaded:27b", "hello");
    rememberSessionTools("sticky-loaded:27b", ["calendar_add"]);
    const second = await turn("loaded:27b", "thanks");
    expect(names(first)).not.toContain("calendar_add");
    expect(names(second)).toContain("calendar_add");
    // Appended after the set the session already sent, so only the end of the tools block moves.
    expect(second.map((t) => t.name).slice(0, first.length)).toEqual(first.map((t) => t.name));
  });

  // Routing is the profile's call, never the provider's: a mission-routed
  // profile keeps its set on every provider, and the default is mission for
  // a local model only.
  it.each(PROVIDER_IDS.map((p) => [p]))("on provider %s, a mission-routed profile keeps its first message's set", async (provider) => {
    declareProfile(`each-${provider}:27b`, "mission");
    const pick = async (message: string) => (await selectTools({
      message, sessionId: `each-${provider}`, channel: "web", allAgentTools: catalog(), bridgeTools: [],
      resolvedProvider: provider, resolvedModel: `each-${provider}:27b`,
    })).tools;
    const first = await pick("send an email");
    const second = await pick("add a calendar entry");
    expect(names(second)).not.toContain("calendar_add");
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(modelToolRouting("unprofiled-model", { provider })).toBe(provider === "local" ? "mission" : "message");
  });

  it("the session's first message ships the same bytes as the next identical one, index ready or not", async () => {
    declareProfile("first:27b", "mission");
    _setToolRAGForTests({ isReady: false, select: async () => [] });
    const first = await turn("first:27b", "hello", true);
    const second = await turn("first:27b", "hello", true);
    expect(JSON.stringify(second.map((t) => t.name))).toBe(JSON.stringify(first.map((t) => t.name)));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("an unprofiled local model keeps per-message routing", async () => {
    const first = await turn("granite3.3:8b", "send an email");
    const second = await turn("granite3.3:8b", "add a calendar entry");
    expect(names(second)).not.toContain("email_send");
  });
});
