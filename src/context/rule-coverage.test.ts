/**
 * Rule coverage — does every behavioural rule still REACH the model?
 *
 * Since the base prompt became priced parts (commit a52b7aa2) the allocator
 * sheds whole `## ` sections on small local windows. "How to work" is the
 * largest part and the first one dropped, so a rule that lives only in that
 * prose is silently gone on the local models that shed it. Rewriting it to
 * principles (2026-09-16) took it from 12,236 tokens to ~5,700, which is why
 * the 65k window no longer sheds anything at all; 32k still does. This test builds the REAL
 * prompt (config/system-prompt.md through the loader, the real builder, the
 * real degrader) for three profiles and asserts each rule in the registry
 * still has at least one delivered channel.
 *
 * A `prompt-part` channel counts only when that part survived for the profile.
 * `tool-description`, `error-message`, `nudge` and `rider` are assembled
 * outside the prompt budget, so they always count.
 */

import { describe, it, expect, vi } from "vitest";

// The App Map is this repo's real map with the most apps it can name, each with
// a long name, not the manifest on this machine: that file lists the owner's
// own apps, so the test passed with none (CI) and failed on a PC with 141.
vi.mock("../manifest-generator/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../manifest-generator/index.js")>();
  const { summarizeManifest, APP_MAP_APPS_SHOWN } = await import("../manifest-generator/summary.js");
  const apps = Array.from({ length: APP_MAP_APPS_SHOWN + 100 }, (_, k) => ({
    name: `a-fairly-long-app-name-${k}`, path: `workspace/apps/a-fairly-long-app-name-${k}`, files: ["index.html"], modifiedMs: k,
  }));
  const summary = summarizeManifest({ ...actual.generateManifest(), apps });
  return { ...actual, getManifestSummary: () => summary };
});
import { createSystemPromptBuilder, type RenderedPromptSection } from "./system-prompt-builder.js";
import { applyCapabilityAwarePromptDegradation } from "./prompt-degradation.js";
import { allRules, deliveredChannels, includedPartIds, type RuleId } from "./rule-registry.js";
import { loadSystemPrompt } from "../config-loader.js";
import type { LocalModelCapabilityProfile } from "../local-runtimes/index.js";
import type { ChatMode } from "../session/mode.js";

function localProfile(model: string, tier: "medium" | "weak", contextWindow: number): LocalModelCapabilityProfile {
  return {
    runtimeId: "ollama",
    baseURL: "http://127.0.0.1:11434/v1",
    model,
    tier,
    maxTools: tier === "weak" ? 20 : 40,
    contextWindow,
    tools: { advertised: true, verified: true, rejectsTools: false },
  };
}

/** The three targets that matter: a cloud turn, and the two local windows we ship against. */
/** A personal agent holding only its starting kit (agents/personal-capabilities.ts). */
const STARTING_KIT_TAGS = new Set(["memory-search", "web-search", "web-read", "tasks", "agent-notes", "agent-ask", "web-browse"]);
const startingKitHolds = (tag: string): boolean => STARTING_KIT_TAGS.has(tag);

const PROFILES: ReadonlyArray<{ name: string; profile: LocalModelCapabilityProfile | null; mode: ChatMode; agentHolds?: (tag: string) => boolean }> = [
  { name: "cloud (no local profile — nothing is shed)", profile: null, mode: "chat" },
  { name: "local medium, 65,536-token window", profile: localProfile("qwen3-coder:30b", "medium", 65_536), mode: "chat" },
  { name: "local weak, 32,768-token window", profile: localProfile("gemma3:12b", "weak", 32_768), mode: "chat" },
  // A code session carries fewer base-prompt parts (context/prompt-mode.ts);
  // every rule must still reach the model there.
  { name: "code session, cloud", profile: null, mode: "code" },
  { name: "code session, local medium, 65,536-token window", profile: localProfile("qwen3-coder:30b", "medium", 65_536), mode: "code" },
  // A personal agent's chat leaves out parts about what it does not hold
  // (prompt-mode.ts promptPartForAgent); every rule must still reach it.
  { name: "personal agent with its starting kit, cloud", profile: null, mode: "chat", agentHolds: startingKitHolds },
  { name: "personal agent with its starting kit, local weak, 32,768-token window", profile: localProfile("gemma3:12b", "weak", 32_768), mode: "chat", agentHolds: startingKitHolds },
];

/**
 * Rules that are NOT delivered on a profile today. This is a PINNED RED FLAG,
 * not an exemption: the assertion below is an exact equality, so fixing a gap
 * (give the rule a tool-description / error-message channel, or move the prose
 * into a `safety` part) fails this test until the entry is removed, and any NEW
 * shed-only rule fails it immediately.
 *
 * Both entries are prose that exists ONLY inside `## How to work`
 * (config/system-prompt.md), class `tuning` (config-loader.ts) — the largest
 * part and therefore the first shed. The 65k window used to shed it too; the
 * principles rewrite (2026-09-16) made the whole prompt fit there, so that
 * profile's gaps are gone. 32k still sheds it and still has them.
 */
const KNOWN_GAPS: Readonly<Record<string, readonly RuleId[]>> = {
  "cloud (no local profile — nothing is shed)": [],
  "local medium, 65,536-token window": [],
  "local weak, 32,768-token window": ["terminal-work-is-never-a-handoff", "never-act-on-your-own-offer"],
  // The same two, for the same reason: 32k still sheds "How to work", which an
  // agent's chat keeps as every chat does. Its shorter prompt opens no new gap.
  "personal agent with its starting kit, local weak, 32,768-token window": ["terminal-work-is-never-a-handoff", "never-act-on-your-own-offer"],
};

async function realPromptSections(mode: ChatMode = "chat", agentHolds?: (tag: string) => boolean): Promise<RenderedPromptSection[]> {
  // The real base prompt, split at its headings by basePromptSections(), plus
  // the builder-owned sections every path gets (runtime-context, agent-rules,
  // recall-reflex, app-manifest). Per-turn dynamic sections are deliberately
  // absent — no rule claims one, and they only ADD pressure, so leaving them
  // out makes this the optimistic case: what survives here is an upper bound.
  const builder = createSystemPromptBuilder({ basePrompt: loadSystemPrompt(), providerHint: "", mode, ...(agentHolds ? { agentHolds } : {}) });
  return (await builder.buildWithTelemetry()).renderedSections;
}

function includedFor(
  sections: readonly RenderedPromptSection[],
  profile: LocalModelCapabilityProfile | null,
): Set<string> {
  return includedPartIds(applyCapabilityAwarePromptDegradation(sections, profile).sections);
}

describe("behavioural rule coverage across prompt profiles", () => {
  it("the allocator really does shed on the local profiles (otherwise this test proves nothing)", async () => {
    const sections = await realPromptSections();
    const cloud = includedFor(sections, PROFILES[0].profile);
    const medium = includedFor(sections, PROFILES[1].profile);
    const weak = includedFor(sections, PROFILES[2].profile);
    expect(cloud.has("core-identity/how-to-work")).toBe(true);
    // 65k fits the whole prompt since the principles rewrite; 32k still doesn't,
    // and `how-to-work` is the first thing it drops — so the assertions below
    // are still measuring a real shed, not an empty one.
    expect(medium.has("core-identity/how-to-work")).toBe(true);
    expect(weak.has("core-identity/how-to-work")).toBe(false);
    // Safety/identity parts are never candidates, so the channels rules lean on survive.
    for (const part of ["runtime-context", "agent-rules", "recall-reflex", "core-identity/core-rules"]) {
      expect(weak.has(part), `${part} should never be shed`).toBe(true);
    }
  });

  for (const { name, profile, mode, agentHolds } of PROFILES) {
    describe(name, () => {
      it("every rule keeps at least one delivered channel", async () => {
        const included = includedFor(await realPromptSections(mode, agentHolds), profile);
        const undelivered: RuleId[] = [];
        const table: string[] = [];
        for (const rule of allRules()) {
          const kept = deliveredChannels(rule, included);
          const shed = rule.channels.filter((c) => !kept.includes(c));
          table.push(
            `${kept.length ? "OK  " : "GONE"} ${rule.id}` +
            ` | delivered: ${kept.map(describeChannel).join(", ") || "(none)"}` +
            (shed.length ? ` | shed: ${shed.map(describeChannel).join(", ")}` : ""),
          );
          if (kept.length === 0) undelivered.push(rule.id);
        }
        // Exact equality: a fixed gap and a new gap both fail here.
        expect(undelivered, `rule delivery for ${name}:\n${table.join("\n")}\n`)
          .toEqual([...(KNOWN_GAPS[name] ?? [])]);
      });
    });
  }

  it("a rule whose only channel is a shed part is reported as undelivered", async () => {
    const included = includedFor(await realPromptSections(), PROFILES[2].profile);
    // shell-posix-not-powershell survives its prose being shed because the
    // bash tool description and shell-translate's cmdlet hint also carry it.
    const shell = deliveredChannels(
      allRules().find((r) => r.id === "shell-posix-not-powershell")!,
      included,
    );
    expect(shell.map((c) => c.kind)).toEqual(["prompt-part", "tool-description", "error-message"]);
    // The hand-off rule has no such backup and is therefore gone.
    const handoff = deliveredChannels(
      allRules().find((r) => r.id === "terminal-work-is-never-a-handoff")!,
      included,
    );
    expect(handoff).toEqual([]);
  });
});

function describeChannel(channel: { kind: string } & Record<string, unknown>): string {
  const detail = channel.part ?? channel.tool ?? channel.source ?? channel.id;
  return `${channel.kind}:${String(detail)}`;
}
