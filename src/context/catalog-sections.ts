/**
 * The project catalog and the connected-APIs list, frozen for the chat, and
 * what changed in them since, said per message.
 *
 * Both sit in the static prompt, ahead of the history, and both can change mid-
 * chat: the catalog is derived from the memory folder (a `remember` adds a
 * project), the APIs list from live connector state (a connector added or
 * gated). Rebuilt per message, one changed line moved the whole cached prefix:
 * on a local runtime that re-read the prompt, tools and history included. So a
 * chat keeps the text it began with (session-prompt-snapshot.ts, like the app
 * manifest and the machine facts), and the lines that came or went since ride
 * the per-message section `catalog-since`, which a local wire carries in the
 * message's trailing row (local-prompt-split.ts) and which says the current
 * state wins.
 */
import type { PromptSection } from "./system-prompt-builder.js";
import { snapshotForSession } from "./session-prompt-snapshot.js";
import type { ChatMode } from "../session/mode.js";

export interface CatalogInputs {
  sessionId?: string;
  mode?: ChatMode;
  memoryDir?: string;
  /** The connected-APIs text as it stands now ("" when none). */
  integrationsContext?: string;
}

async function currentCatalog(memoryDir: string): Promise<string> {
  try {
    const { getProjectCatalogSection } = await import("../memory/project-catalog.js");
    return getProjectCatalogSection(memoryDir);
  } catch { return ""; }
}

function catalogApplies(opts: CatalogInputs): opts is CatalogInputs & { memoryDir: string } {
  // A code session works in one project folder and fetches the others by
  // search (recall-reflex-section.ts names the tool).
  return !!opts.memoryDir && opts.mode !== "code";
}

/** The two frozen static sections, in prompt order. */
export function catalogSections(opts: CatalogInputs): PromptSection[] {
  const out: PromptSection[] = [];
  if (catalogApplies(opts)) {
    const memoryDir = opts.memoryDir;
    out.push({
      id: "project-catalog", label: "Project Catalog", type: "static", policy: "degradable", spentOn: "memory", priority: "navigation",
      build: () => snapshotForSession(opts.sessionId, "project-catalog", () => currentCatalog(memoryDir)),
    });
  }
  out.push({
    id: "integrations", label: "Connected APIs", type: "static", policy: "degradable", spentOn: "system_prompt", priority: "navigation",
    build: () => snapshotForSession(opts.sessionId, "integrations", async () => opts.integrationsContext ?? ""),
  });
  return out;
}

function lines(text: string): string[] {
  return text.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim() !== "");
}

/** The lines `current` has that `frozen` lacks, and the reverse; "" when equal. */
export function linesChangedSince(label: string, frozen: string, current: string): string {
  const before = new Set(lines(frozen));
  const now = new Set(lines(current));
  const added = [...now].filter((l) => !before.has(l));
  const removed = [...before].filter((l) => !now.has(l));
  if (added.length === 0 && removed.length === 0) return "";
  return [
    `${label}:`,
    ...(added.length > 0 ? ["Now present:", ...added] : []),
    ...(removed.length > 0 ? ["No longer present:", ...removed] : []),
  ].join("\n");
}

/**
 * What the frozen sections above no longer match. Per message; empty (and so
 * not rendered) while nothing changed.
 */
export function catalogSinceSection(opts: CatalogInputs): PromptSection {
  return {
    id: "catalog-since", label: "Catalog Changes", type: "dynamic", policy: "degradable", spentOn: "system_prompt", priority: "navigation",
    shouldInclude: () => !!opts.sessionId,
    build: async () => {
      const parts: string[] = [];
      if (catalogApplies(opts)) {
        const memoryDir = opts.memoryDir;
        const frozen = await snapshotForSession(opts.sessionId, "project-catalog", () => currentCatalog(memoryDir));
        parts.push(linesChangedSince("Project catalog", frozen, await currentCatalog(memoryDir)));
      }
      const current = opts.integrationsContext ?? "";
      const frozenApis = await snapshotForSession(opts.sessionId, "integrations", async () => current);
      parts.push(linesChangedSince("Connected APIs", frozenApis, current));
      const body = parts.filter(Boolean);
      if (body.length === 0) return "";
      return "\n\n" + ["<catalog_changes>",
        "These changed after the project catalog and connected-APIs sections in the system prompt were loaded for this chat. Where they differ, these are current.",
        ...body, "</catalog_changes>"].join("\n") + "\n";
    },
  };
}
