/**
 * The [head | trailing row] split of the system prompt, on every provider.
 *
 * Two things are pinned. The split itself: per-op sections go to the tail in
 * order, everything else stays in the head in order, and head+tail account
 * for every byte. And the classification's COVERAGE: every section id the
 * builders can emit is in exactly one of the two sets, checked by scanning the
 * builders' source, so a section added later fails here instead of silently
 * breaking the prefix (an unclassified id lands in the head by default and
 * re-prefills the tools and history at every user message — the exact thing
 * the split exists to stop).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { HEAD_SECTION_IDS, NOTICE_SECTION_IDS, TRAILING_SECTION_IDS, localPromptSplit, recalledContextText, splitPromptForStablePrefix, trailingRowText } from "./local-prompt-split.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { RECALLED_CONTEXT_CLOSE, RECALLED_CONTEXT_OPEN } from "../../harness-text.js";
import type { RenderedPromptSection } from "../../context/system-prompt-builder.js";

/** The split reads id and text only; the measurement is irrelevant to it. */
function section(id: string, text: string, type: "static" | "dynamic" = "dynamic"): RenderedPromptSection {
  return { id, label: id, type, policy: "required", text } as unknown as RenderedPromptSection;
}

/** Every `id: "…"` and every `["id", "Label", …]` tuple in the files that add sections. */
function emittedSectionIds(): Set<string> {
  const files = [
    "src/context/system-prompt-builder.ts",
    "src/context/recall-reflex-section.ts",
    "src/context/catalog-sections.ts",
    "src/agent-request/prepare-request/build-system-prompt.ts",
    "src/agent-request/prepare-request.ts",
    "src/canonical-loop/chat-runner/create-op.ts",
    "src/canonical-loop/agent-runner/prompt.ts",
    "src/server/voice-prompt-plan.ts",
  ];
  const ids = new Set<string>();
  for (const f of files) {
    const src = readFileSync(join(process.cwd(), f), "utf8");
    for (const m of src.matchAll(/\bid: "([a-z][a-z0-9-]*)"/g)) ids.add(m[1]);
    for (const m of src.matchAll(/\[\s*"([a-z][a-z0-9-]*)",\s*"[^"]+",\s*"(?:required|degradable)"/g)) ids.add(m[1]);
  }
  return ids;
}

describe("splitPromptForStablePrefix", () => {
  it("puts per-op sections in the tail, keeps everything else in the head, and loses no bytes", () => {
    const sections = [
      section("core-identity/identity", "IDENTITY ", "static"),
      section("core-identity/core-rules", "RULES ", "static"),
      section("tool-guidance", "TOOLS ", "static"),
      section("context-block", "MEMORY-CONTEXT "),
      section("context-block-volatile", "TODAY "),
      section("relevant-memories", "RECALL "),
      section("file-access", "FILE-ACCESS "),
      section("notifications", "NOTIFY "),
      section("model-family-rider", "RIDER "),
      section("canary", "CANARY "),
    ];
    const { head, tail, tailIds } = splitPromptForStablePrefix(sections);
    // The memory context's stable half (profile, core_memory) is head: it
    // rode the tail whole until 2026-11-02, re-read with every message.
    expect(head).toBe("IDENTITY RULES TOOLS MEMORY-CONTEXT FILE-ACCESS RIDER CANARY ");
    expect(tail).toBe("TODAY RECALL NOTIFY ");
    expect(tailIds).toEqual(["context-block-volatile", "relevant-memories", "notifications"]);
    expect(head.length + tail.length).toBe(sections.reduce((n, s) => n + s.text.length, 0));
  });

  it("an op with no per-op section has an empty tail — nothing is appended for nothing", () => {
    const { head, tail } = splitPromptForStablePrefix([section("core-identity/identity", "X", "static"), section("canary", "C")]);
    expect(head).toBe("XC");
    expect(tail).toBe("");
  });

  it("the three sets are disjoint", () => {
    for (const id of TRAILING_SECTION_IDS) expect(HEAD_SECTION_IDS.has(id) || NOTICE_SECTION_IDS.has(id), id).toBe(false);
    for (const id of NOTICE_SECTION_IDS) expect(HEAD_SECTION_IDS.has(id), id).toBe(false);
  });

  it("every section id the builders emit is classified as head, tail or notice", () => {
    const emitted = emittedSectionIds();
    expect(emitted.size).toBeGreaterThan(20);
    const classified = (id: string) => HEAD_SECTION_IDS.has(id) || TRAILING_SECTION_IDS.has(id) || NOTICE_SECTION_IDS.has(id);
    const unclassified = [...emitted].filter((id) => !classified(id));
    expect(unclassified, "add each to HEAD_SECTION_IDS (session-stable), TRAILING_SECTION_IDS (per-op data) or NOTICE_SECTION_IDS (per-message instructions)").toEqual([]);
    // And nothing classified is a ghost the builders no longer emit.
    // `core-identity` is the family of every base-prompt part (core-identity/<heading>).
    const ghosts = [...HEAD_SECTION_IDS, ...TRAILING_SECTION_IDS, ...NOTICE_SECTION_IDS].filter((id) => id !== "core-identity" && !emitted.has(id));
    expect(ghosts).toEqual([]);
  });
});

/**
 * The learned-workflow nudge and the attachment note change with every
 * message. In the head they changed the system text's last ~800 characters,
 * and a Grok follow-up re-read 50k+ tokens of tools and history behind them
 * (2026-12-01: 20,864 of 75,334 cached). Two messages that differ only in
 * those notes must now send the same system text.
 */
describe("per-message notices", () => {
  const prompt = (protocol: string, attachment: string) => [
    section("core-identity/identity", "IDENTITY ", "static"),
    section("tool-guidance", "TOOLS ", "static"),
    section("relevant-memories", "RECALL "),
    section("learned-protocol", protocol),
    section("file-attachments", attachment),
  ];

  it("leave the head, so two messages with different notices send one system text", () => {
    const a = splitPromptForStablePrefix(prompt("[HARNESS NOTE: LEARNED WORKFLOW] load jobs_logo", ""));
    const b = splitPromptForStablePrefix(prompt("[HARNESS NOTE: LEARNED WORKFLOW] load memory_recall", "The user attached SO-56162.pdf"));
    expect(a.head).toBe("IDENTITY TOOLS ");
    expect(b.head).toBe(a.head);
    expect(b.notices).toBe("[HARNESS NOTE: LEARNED WORKFLOW] load memory_recallThe user attached SO-56162.pdf");
    expect(b.noticeIds).toEqual(["learned-protocol", "file-attachments"]);
  });

  it("ride the trailing row after the recalled-data close marker, still read as instructions", () => {
    const row = trailingRowText(splitPromptForStablePrefix(prompt("[HARNESS NOTE: LEARNED WORKFLOW] load x", "")))!;
    expect(row).toBe(`${RECALLED_CONTEXT_OPEN}\nRECALL\n${RECALLED_CONTEXT_CLOSE}\n\n[HARNESS NOTE: LEARNED WORKFLOW] load x`);
    expect(row.indexOf("LEARNED WORKFLOW")).toBeGreaterThan(row.indexOf(RECALLED_CONTEXT_CLOSE));
    // Notices alone still make a row; nothing makes none.
    expect(trailingRowText({ tail: "", notices: " NOTE " })).toBe("NOTE");
    expect(trailingRowText({ tail: " ", notices: "" })).toBeNull();
  });

  /**
   * Every provider, so a new one fails here until it is placed. `split`: its
   * cache keys on the prompt's prefix with the system text first (a token
   * prefix, the request's leading bytes, or breakpoints the request marks), so
   * what changes per message goes to the trailing row. `whole` is for a
   * provider shown to cache by something other than the prefix; none is known.
   * Until 2026-12-24 only xAI and local models split, and every other chat
   * read its whole conversation again at each message.
   */
  const PLACEMENT: Record<ProviderId, "split" | "whole"> = {
    xai: "split",
    local: "split",
    codex: "split",
    openai: "split",
    anthropic: "split",
    "anthropic-api": "split",
    "ollama-cloud": "split",
    gemini: "split",
    cerebras: "split",
    custom: "split",
  };

  it.each([...PROVIDER_IDS])("%s: notices are placed as its prompt caching needs", (provider) => {
    expect(PLACEMENT[provider], `place ${provider} in PLACEMENT`).toBeDefined();
    const split = localPromptSplit({ provider, model: provider === "local" ? "qwen3.8:27b" : "m", renderedPromptSections: prompt("NUDGE", "FILES") }, `s-notice-${provider}`);
    if (PLACEMENT[provider] === "split") {
      expect(split?.head).not.toContain("NUDGE");
      expect(trailingRowText(split!)).toContain("NUDGEFILES");
    } else {
      // The whole prompt is the system message: the notices are in it.
      expect(split).toBeNull();
    }
  });
});

describe("localPromptSplit / recalledContextText", () => {
  const sections = [section("core-identity/identity", "IDENTITY ", "static"), section("relevant-memories", "RECALL ")];

  // A Grok call re-read most of its prompt at every message while the per-op
  // sections sat in the system text (2026-11-16); a Claude chat wrote 98-266k
  // tokens to cache at every message for the same reason (2026-12-24).
  it.each([...PROVIDER_IDS])("%s: the system text is the same for two messages whose per-message sections differ", (provider) => {
    const model = provider === "local" ? "qwen3.8:27b" : "m";
    const at = (clock: string) => [...sections, section("context-block-volatile", `<current_datetime>${clock}</current_datetime>`)];
    const first = localPromptSplit({ provider, model, renderedPromptSections: at("09:00") }, `s-split-${provider}`);
    const second = localPromptSplit({ provider, model, renderedPromptSections: at("09:06") }, `s-split-${provider}`);
    expect(first?.head).toBe("IDENTITY ");
    expect(second?.head).toBe(first?.head);
    expect(second?.headSections.map((s) => s.id)).toEqual(["core-identity/identity"]);
    expect(second?.tail).toBe("RECALL <current_datetime>09:06</current_datetime>");
  });

  it("keeps the chat's first memory context in the head and leads the tail with what memory gained", () => {
    const withMemory = (core: string) => [section("context-block", core), ...sections];
    const first = localPromptSplit({ provider: "local", model: "qwen3.8:27b", renderedPromptSections: withMemory("- likes tea\n") }, "s-pin");
    const second = { provider: "local", model: "qwen3.8:27b", renderedPromptSections: withMemory("- likes tea\n- has a pothos\n") };
    const split = localPromptSplit(second, "s-pin");
    expect(split?.head).toBe(first?.head);
    expect(split?.tail).toMatch(/^<memory_changes>\n[^]*\n- has a pothos\n<\/memory_changes>\n\nRECALL $/);
    // The adapter and the op seed read one split: asking again tells nothing twice.
    expect(localPromptSplit(second, "s-pin")).toBe(split);
  });

  it("frames the tail as recalled data, and renders nothing for nothing", () => {
    expect(recalledContextText(" RECALL \n")).toBe(`${RECALLED_CONTEXT_OPEN}\nRECALL\n${RECALLED_CONTEXT_CLOSE}`);
    expect(recalledContextText("  \n ")).toBeNull();
  });
});
