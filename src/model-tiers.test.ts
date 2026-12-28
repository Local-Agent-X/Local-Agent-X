/**
 * Tier-compact tool schemas (src/model-tiers.ts: shrinkToolsForTier).
 *
 * The medium-tier manifest — the ESSENTIAL_TOOLS_ORDER set plus the two
 * intent slots — went to a 65k local model at ~13.6k tokens (~590 per tool),
 * nearly all of it Claude-length prose. This pins the class fix: every tool
 * may carry a `compactDescription` that medium AND weak tiers ship instead,
 * parameter descriptions over COMPACT_PARAM_DESCRIPTION_MAX chars are
 * shortened, and the strong tier is byte-for-byte untouched. Sizes are
 * measured with the SAME estimator the request-fit gate uses
 * (toolManifestTokens) over the wire shape the adapters send
 * ({name, description, parameters}) so the number here is the number the
 * model actually pays.
 */
import { describe, expect, it } from "vitest";
import { COMPACT_PARAM_DESCRIPTION_MAX, ESSENTIAL_TOOLS_ORDER, compactSchemaDescriptions, shrinkToolsForTier } from "./tools/tier-tool-set.js";
import { toolManifestTokens } from "./context-manager/request-fit.js";
import { collectArgViolations } from "./tool-execution/arg-validation.js";
import { collectRuntimeTools } from "./tools/runtime-tool-names.js";
import type { ToolDefinition } from "./types.js";

/** Authored bound on a compact description (ToolDefinition.compactDescription). */
const COMPACT_MAX = 220;

/** The live medium set from the "[tools] Shrunk 63→23" log line: the essentials
 *  plus the intent-slot tools that turn actually admitted. */
const MEDIUM_SET = [...new Set([
  ...ESSENTIAL_TOOLS_ORDER,
  "edit_lines", "multi_edit", "mission_schedule_list", "mission_schedule_create",
])];

/** The whole runtime catalog, plugins included (collectRuntimeTools): the
 *  essentials name app tools (setting, sidebar_pin, agent_spawn, …) that live
 *  in plugins, not in allTools. */
const RUNTIME_CATALOG = [...(await collectRuntimeTools()).values()];

function realCatalog(): ToolDefinition[] {
  return RUNTIME_CATALOG;
}

function mediumSet(): ToolDefinition[] {
  const catalog = realCatalog();
  return MEDIUM_SET.map((name) => {
    const t = catalog.find((c) => c.name === name);
    if (!t) throw new Error(`medium-set tool missing from catalog: ${name}`);
    return t;
  });
}

/** What the provider adapters put on the wire (openai-compat / codex / gemini). */
const wire = (t: { name: string; description: string; parameters?: Record<string, unknown> }) =>
  ({ name: t.name, description: t.description, parameters: t.parameters });

/** Deep copy with every `description` key removed — the validation-bearing skeleton. */
function skeleton(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(skeleton);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === "description") continue;
      out[k] = skeleton(val);
    }
    return out;
  }
  return v;
}

function walkDescriptions(schema: unknown, visit: (desc: string) => void): void {
  if (!schema || typeof schema !== "object") return;
  const o = schema as Record<string, unknown>;
  if (typeof o.description === "string") visit(o.description);
  if (o.properties && typeof o.properties === "object") {
    for (const v of Object.values(o.properties as Record<string, unknown>)) walkDescriptions(v, visit);
  }
  if (o.items) walkDescriptions(o.items, visit);
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(o[key])) for (const b of o[key] as unknown[]) walkDescriptions(b, visit);
  }
}

describe("compactDescription — authored coverage for the medium set", () => {
  it("every medium-set tool ships a description of at most 220 chars to a medium model", () => {
    for (const t of mediumSet()) {
      const shipped = t.compactDescription ?? t.description;
      expect(shipped.length, `${t.name}: ${shipped.length} chars`).toBeLessThanOrEqual(COMPACT_MAX);
    }
  });

  it("keeps the safety rules a compact text must not drop", () => {
    const byName = new Map(mediumSet().map((t) => [t.name, t.compactDescription ?? t.description]));
    expect(byName.get("bash")).toMatch(/POSIX sh/);
    expect(byName.get("bash")).toMatch(/env\/credential/i);
    expect(byName.get("write")).toMatch(/2000 chars/);
    expect(byName.get("edit")).toMatch(/content must match/i);
    expect(byName.get("read")).toMatch(/do NOT chunk/);
    expect(byName.get("multi_edit")).toMatch(/ATOMICALLY/);
    expect(byName.get("generate_video")).toMatch(/never call send_video/);
    expect(byName.get("self_edit")).toMatch(/developer_mode/);
    expect(byName.get("remember")).toMatch(/provenance/);
    expect(byName.get("browser")).toMatch(/screen_capture/);
    expect(byName.get("setting")).toMatch(/security setting ONLY when the user explicitly asked/);
  });
});

describe("shrinkToolsForTier — medium manifest size", () => {
  it("is at least 50% smaller than the full-text manifest and under the measured ceiling", () => {
    const set = mediumSet();
    const before = toolManifestTokens(set.map(wire));
    const shrunk = shrinkToolsForTier(set, "medium", set, set.length);
    const after = toolManifestTokens(shrunk.map(wire));
    expect(shrunk.map((t) => t.name)).toEqual(set.map((t) => t.name));
    // Measured 2026-09-07 over 25 tools: 14,030 → 6,352 (55% smaller). The
    // full-text baseline is pinned loosely so the assertion means "compaction
    // still buys ≥50%", not "the catalog never grows".
    //
    // Re-measured 2026-09-16 at 29 tools: 9,619. The four office families
    // (presentation/document/spreadsheet/pdf) joined the essentials because a
    // medium model could not otherwise reach the tool that produces the
    // deliverable it was asked for (deliverable-path.test.ts). Each costs ~800
    // tokens and almost all of it is the flat union PARAMETER schema, not
    // prose — their compact descriptions are already at the 220-char cap. So
    // this ceiling moved deliberately: 9.6k of tools against muse's 65k window
    // is ~15%, which buys a working deck. If it needs to come back down, the
    // lever is collapsing those families to the `{action, params}` schema for
    // medium tier, NOT trimming the descriptions again.
    //
    // Re-measured 2026-10-19: 10,022. http_request gained save_to, the download
    // path the shell's network-client refusals now point a model to, so a
    // medium model needs it on the wire. The ceiling moved 10,000 → 10,100.
    //
    // Re-measured 2026-10-21: 10,114. mission_schedule_create gained
    // `secrets`, the key plan a scheduled job is approved to send (its
    // descriptions already cut to a few words), so a job scheduled from a
    // medium model's chat does not stall at run time on a key the user would
    // have named. The ceiling moved 10,100 → 10,200.
    //
    // Re-measured 2026-11-06: 10,556. update_plan and wrap_up joined the
    // essentials (ranks 31-32): reachable only through tool_search, a local
    // model never laid out its steps or said what it left unchecked, the
    // Terminal-Bench 2.0 loss class against Hermes. ~440 tokens, under 0.3% of
    // the 172k window the local 27B runs at. The ceiling moved 10,200 → 10,600.
    //
    // Re-measured 2026-11-08: 10,652. browser gained `path` and `paths`, the
    // file a medium model hands to a page's file chooser through the new
    // upload action; without them on the wire a form that wants a document
    // from disk ends the run. ~50 tokens. The ceiling moved 10,600 → 10,700.
    //
    // Re-measured 2026-11-17: 10,774. browser gained `press` with `key` and
    // `hold_ms`: the only way to press a key in a page (a keyboard game,
    // Escape on a dialog, Enter in a field). Without it a model checking a
    // keyboard page looked for another tool, then wrote its own headless test
    // (park-walk, the 2026-11-17 parity battery). ~75 tokens. The ceiling
    // moved 10,700 → 10,800.
    //
    // Re-measured 2026-11-23: 10,847. presentation gained `design`, the
    // curated look a deck is made in (office-designs.ts): without it every
    // deck a medium model made was navy on white whatever it was for. The
    // enum is the cost, ~12 tokens. The ceiling moved 10,800 → 10,850.
    //
    // Re-measured 2026-11-23: 10,912. presentation gained `purpose` (pitch,
    // sales, update, training, report, legal, kids, promo): it sets the
    // deck's limits and the playbook the agent reviews its slides against
    // (deck-purposes.ts). The enum is the cost, ~16 tokens. The ceiling
    // moved 10,850 → 10,925.
    //
    // Re-measured 2026-11-23: 11,014. presentation, document, spreadsheet and
    // pdf gained `brand`, the saved company look a file is made in
    // (brand-theme.ts). Code fills it when the user names a brand
    // (brand-match.ts), so its compact text is one short sentence for "none"
    // and the brand the message does not name; ~22 tokens a family. The
    // ceiling moved 10,925 → 11,025.
    //
    // Re-measured 2026-12-01: 11,991. Seven essentials joined at ranks 33-39
    // (setting, agent_spawn, agent_list, task_create, mission_schedule_create,
    // sidebar_pin, view_image): under essentials membership each was reached
    // only after a tool_search, on every run of the everyday request that
    // needed it, and a search is a whole extra step (tier-tool-set.ts). With
    // compact descriptions they cost ~970 tokens here; mission_schedule_create
    // was already in this set as an intent-slot pick. The ceiling moved
    // 11,025 → 12,000.
    //
    // Re-measured 2026-12-13: 12,042. agent_spawn gained `continue_branch`,
    // the kept branch of a worker that was cancelled, failed or interrupted:
    // without it a new worker started over and the work it would carry on
    // sat unmerged. Its description is one short sentence; ~10 tokens. The
    // ceiling moved 12,000 → 12,050.
    //
    // Re-measured 2026-12-13: 12,076. agent_spawn gained `effort`, the
    // thinking level a run uses when the user asked for one other than the
    // chat's (spawn-model.ts); its enum is most of the cost, ~34 tokens. The
    // ceiling moved 12,050 → 12,100.
    //
    // Re-measured 2026-12-17: 12,138. mission_schedule_create gained
    // `allowed_tools`, the only tools a scheduled job's runs may use
    // (cron/job-tool-limit.ts): a prompt line telling a small model not to
    // write files did not stop it rewriting the user's rules file. ~16 tokens.
    // The ceiling moved 12,100 → 12,150.
    //
    // Re-measured 2026-12-22: 12,376. generate_video gained `model`,
    // `resolution`, `aspect_ratio`, `first_frame`, `last_frame` and
    // `save_last_frame` (image-tools/generate-video-args.ts): without them on
    // the wire a medium model cannot ask xAI for 1080p, a vertical clip, or a
    // clip that opens on an exact image, which is what carrying one shot into
    // the next needs. Each description is kept whole by the compaction and
    // none carries an enum; ~40 tokens a parameter. The ceiling moved
    // 12,150 → 12,400.
    //
    // Re-measured 2026-12-23: 12,434. agent_spawn gained the required
    // `when_done` (agents/spawn-when-done.ts): the agent says, in the call that
    // starts a worker, whether it will act on the report, and its chat is
    // woken for a clean finish only then. This tier is the one that sat idle
    // with a review's findings, so it gets the two values with what each
    // means, in a description written to fit under the compaction's cut
    // (113 characters) instead of being reduced to its first sentence.
    // ~58 tokens. The ceiling moved 12,400 → 12,450.
    expect(before).toBeGreaterThan(12_000);
    expect(after).toBeLessThanOrEqual(before / 2);
    //
    // Re-measured 2026-12-26: 12,467. update_plan and wrap_up state the
    // character limits of the fields they refuse past (a61661352): text written
    // for someone to read is sent back whole or refused, never cut, so the
    // model has to be told the limit. ~18 tokens. The ceiling moved
    // 12,450 -> 12,475.
    //
    // Re-measured 2026-12-28: 12,610. remember, memory_save,
    // memory_set_user_field and memory_update_profile gained `quote`, and
    // remember `quotes` (memory/owner-quote.ts): the user's words a save rests
    // on, which is how the gate can know a fact is theirs instead of guessing
    // from shared words. ~143 tokens. The ceiling moved 12,475 -> 12,625.
    expect(after).toBeLessThanOrEqual(12_625);
  });

  it("shortens parameter descriptions past the cap and leaves shorter ones verbatim", () => {
    const set = mediumSet();
    const shrunk = shrinkToolsForTier(set, "medium", set, set.length);
    let shortened = 0;
    for (const t of shrunk) {
      walkDescriptions(t.parameters, (d) => {
        expect(d.length, `${t.name} param description`).toBeLessThanOrEqual(COMPACT_PARAM_DESCRIPTION_MAX);
      });
    }
    for (const t of set) walkDescriptions(t.parameters, (d) => { if (d.length > COMPACT_PARAM_DESCRIPTION_MAX) shortened++; });
    expect(shortened).toBeGreaterThan(0); // the cap is doing work on the real catalog
  });
});

describe("shrinkToolsForTier — schemas still validate", () => {
  it("keeps every type / enum / required / items key byte-identical (only prose changes)", () => {
    const set = mediumSet();
    const shrunk = shrinkToolsForTier(set, "medium", set, set.length);
    for (let i = 0; i < set.length; i++) {
      expect(skeleton(shrunk[i].parameters)).toEqual(skeleton(set[i].parameters));
    }
  });

  it("the arg validator gives the same verdicts on the compact schema", () => {
    const set = mediumSet();
    const shrunk = shrinkToolsForTier(set, "medium", set, set.length);
    type Schema = Parameters<typeof collectArgViolations>[1];
    const browserFull = set.find((t) => t.name === "browser")!.parameters as Schema;
    const browserCompact = shrunk.find((t) => t.name === "browser")!.parameters as Schema;
    const good = { action: "navigate", url: "https://example.com" };
    const bad = { action: "teleport", ref: "5" };
    expect(collectArgViolations(good, browserCompact)).toEqual([]);
    expect(collectArgViolations(bad, browserCompact)).toEqual(collectArgViolations(bad, browserFull));
    expect(collectArgViolations(bad, browserCompact).length).toBeGreaterThan(0);
  });

  it("never mutates the shared catalog object", () => {
    const set = mediumSet();
    const snapshot = JSON.stringify(set.map(wire));
    shrinkToolsForTier(set, "medium", set, set.length);
    shrinkToolsForTier(set, "weak", set);
    expect(JSON.stringify(set.map(wire))).toBe(snapshot);
  });
});

describe("shrinkToolsForTier — tier fallbacks", () => {
  const long = "Long tool description. ".repeat(20).trim(); // > 150 chars, first sentence short
  const longParam = "A parameter description that runs well past the compaction cap so the schema shrinker has something to do here. Second sentence.";
  const mk = (over: Partial<{ compactDescription: string }> = {}) => ({
    name: "t",
    description: long,
    parameters: { type: "object", properties: { x: { type: "string", description: longParam } }, required: ["x"] },
    ...over,
  });

  it("strong: same objects back, byte-for-byte", () => {
    const tools = [mk({ compactDescription: "Compact." }), mk()];
    const out = shrinkToolsForTier(tools, "strong");
    expect(out[0]).toBe(tools[0]);
    expect(out[1]).toBe(tools[1]);
    expect(JSON.stringify(out)).toBe(JSON.stringify(tools));
  });

  it("medium: compactDescription when present, the full description when absent", () => {
    const [withCompact, without] = shrinkToolsForTier([mk({ compactDescription: "Compact." }), mk()], "medium");
    expect(withCompact.description).toBe("Compact.");
    expect(without.description).toBe(long);
  });

  it("weak: compactDescription when present, the historical first-sentence truncation when absent", () => {
    const [withCompact, without] = shrinkToolsForTier([mk({ compactDescription: "Compact." }), mk()], "weak");
    expect(withCompact.description).toBe("Compact.");
    expect(without.description).toBe("Long tool description.");
  });

  it("medium and weak both compact parameter prose; a tool with no parameters is fine", () => {
    for (const tier of ["medium", "weak"] as const) {
      const [t] = shrinkToolsForTier([mk()], tier);
      const x = (t.parameters!.properties as Record<string, { description: string }>).x;
      expect(x.description.length).toBeLessThanOrEqual(COMPACT_PARAM_DESCRIPTION_MAX);
      expect(x.description.startsWith("A parameter description")).toBe(true);
      const [bare] = shrinkToolsForTier([{ name: "bare", description: "Short." }], tier);
      expect(bare).toEqual({ name: "bare", description: "Short.", parameters: undefined });
    }
  });
});

describe("compactSchemaDescriptions", () => {
  it("recurses into items and anyOf branches and copies rather than mutates", () => {
    const longDesc = "x".repeat(130) + ". tail";
    const schema = {
      type: "object",
      properties: {
        list: { type: "array", items: { type: "string", description: longDesc } },
        either: { anyOf: [{ type: "string", description: longDesc }, { type: "number" }] },
      },
      required: ["list"],
    };
    const out = compactSchemaDescriptions(schema);
    const items = (out.properties as Record<string, { items: { description: string } }>).list.items;
    const branch = (out.properties as Record<string, { anyOf: Array<{ description?: string }> }>).either.anyOf[0];
    expect(items.description.length).toBeLessThanOrEqual(COMPACT_PARAM_DESCRIPTION_MAX);
    expect(branch.description!.length).toBeLessThanOrEqual(COMPACT_PARAM_DESCRIPTION_MAX);
    expect((schema.properties.list.items as { description: string }).description).toBe(longDesc);
    expect(skeleton(out)).toEqual(skeleton(schema));
  });
});
