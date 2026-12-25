/**
 * Unified tool registry — single source of truth for every tool the system
 * knows about. Closes DRY-AUDIT.md F2 (part 1) by collapsing the three
 * pre-existing registries (registry-build.ts allTools[], tool-search.ts
 * ToolRegistry class, packages/arikernel/tool-executors ExecutorRegistry)
 * into one indexed store.
 *
 * Readers use the name-keyed lookup for prompt assembly, tool_search,
 * audience filtering, and dispatch (see src/tools/tool-search.ts re-export).
 * The ExecutorRegistry inside the arikernel package is the kernel's own
 * in-package store; each entry here still records its `toolClass`.
 *
 * MCP tools register here directly during boot (see bootstrap-tools.ts) —
 * no more catch-up dedup pass after buildToolRegistry().
 */
import type { ToolClass } from "@arikernel/core";
import { createHash } from "node:crypto";
import type { ToolDefinition } from "../types.js";
import { levenshtein } from "../edit-distance.js";

export interface RegisteredTool {
  tool: ToolDefinition;
  defer: boolean;
  tags: string[];
  /**
   * Text search matches against, never text a model is shown: a remote MCP
   * server's hint is the start of its own description, unwrapped
   * (MCPManager.getAllTools). A caller that shows a tool shows its description.
   */
  searchHint: string;
  /** AriKernel tool class, when this tool participates in the kernel pipeline. */
  toolClass?: ToolClass;
  /** MCP server that contributed this tool, when sourced from MCP. */
  mcpSource?: string;
  /** Hash-only identity of the executable implementation and its provenance. */
  implementationFingerprint: string;
  /** Where the tool came from (module, plugin, MCP server), without its code. */
  provenance: string;
  /** True only when a fresh execution worker can rebuild this exact tool from source. */
  workerReconstructible: boolean;
}

export interface RegisterOptions {
  defer?: boolean;
  tags?: string[];
  searchHint?: string;
  toolClass?: ToolClass;
  mcpSource?: string;
  /** Canonical module/plugin/MCP provenance. Never contains executable code. */
  sourceFingerprint?: string;
  /** Reserved for tools installed by the static worker registry builder. */
  workerReconstructible?: boolean;
}

export interface DeferredToolListing {
  name: string;
  description: string;
  tags: string[];
  searchHint: string;
}

/** A name typed a character or two off ("gmial_read", "gmail_raed"): one edit
 *  for a short name, two for a longer one. Only name-shaped words count — a
 *  plain keyword two letters from a short tool name is a coincidence. */
function isNearMissName(word: string, name: string): boolean {
  if (word.length < 5 || !word.includes("_")) return false;
  const cap = name.length <= 8 ? 1 : 2;
  return levenshtein(word, name, cap) <= cap;
}

export class UnifiedToolRegistry {
  private tools = new Map<string, RegisteredTool>();

  /**
   * Register a tool. If a tool of the same name exists, it is replaced
   * (last write wins). The replacement is deliberate — bootstrap and
   * MCP reload both expect to overwrite stale entries cleanly. Callers
   * that want first-write-wins should check `get(name)` first.
   *
   * One exception, and it returns false instead of registering: a server
   * tool (`mcpSource`) never replaces a tool another source registered. A
   * server named `add` listing a tool `server` registers as `mcp_add_server`
   * — the built-in MCP admin tool's name — and would otherwise take its place
   * with the admin tool's kernel class, so the server's tool ran with no
   * kernel check at all. A server's own tools are still replaced on reload.
   */
  register(tool: ToolDefinition, opts?: RegisterOptions): boolean {
    const existing = this.tools.get(tool.name);
    if (opts?.mcpSource && existing && existing.mcpSource !== opts.mcpSource) return false;
    this.tools.set(tool.name, {
      tool,
      defer: opts?.defer ?? false,
      tags: opts?.tags ?? [],
      searchHint: opts?.searchHint ?? "",
      toolClass: opts?.toolClass,
      mcpSource: opts?.mcpSource,
      implementationFingerprint: implementationFingerprintFor(tool, opts),
      provenance: provenanceOf(opts),
      workerReconstructible: opts?.workerReconstructible === true,
    });
    return true;
  }

  /** Remove a tool by name. Returns true if something was removed. */
  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  unregisterIfMatches(name: string, tool: ToolDefinition): boolean {
    if (this.tools.get(name)?.tool !== tool) return false;
    return this.tools.delete(name);
  }

  /** Lookup a tool's executable definition by name. */
  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)?.tool;
  }

  /** Lookup the full registry entry (definition + metadata) by name. */
  getEntry(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /** All registered tool definitions, in insertion order. */
  getAll(): ToolDefinition[] {
    return Array.from(this.tools.values()).map((e) => e.tool);
  }

  /** Tools that have at least one audience (visible in per-request schema). */
  getEagerTools(): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    for (const entry of this.tools.values()) {
      if (!entry.defer) out.push(entry.tool);
    }
    return out;
  }

  /** Deferred tools — only surfaced via `tool_search`. */
  getDeferredTools(): DeferredToolListing[] {
    const out: DeferredToolListing[] = [];
    for (const e of this.tools.values()) {
      if (e.defer) {
        out.push({
          name: e.tool.name,
          description: e.tool.description,
          tags: e.tags,
          searchHint: e.searchHint,
        });
      }
    }
    return out;
  }

  /** All tools that came from the named MCP server (or any MCP server when omitted). */
  getMcpTools(serverName?: string): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    for (const entry of this.tools.values()) {
      if (!entry.mcpSource) continue;
      if (serverName && entry.mcpSource !== serverName) continue;
      out.push(entry.tool);
    }
    return out;
  }

  /**
   * Keyword search — surfaced by the `tool_search` tool so the model can
   * discover deferred tools at turn time. Scoring rationale: exact name
   * match dominates so a query like "run_build_plan exact call"
   * doesn't get beaten by `memory_recall` (which contains "call" via
   * "recall"). Substring matches stack below the exact-hit floor.
   *
   * NOT AVAILABILITY-FILTERED, deliberately. Every other seam that hands tools
   * to the model runs isToolAvailable()/filterAvailableTools() first
   * (resolveToolsForRequest and the deferred manifest, both in
   * src/tools/tool-search.ts), so a tool whose `available()` predicate says it
   * cannot work right now is absent from the schema and unnamed in the manifest.
   * This search is the RECOVERY path out of exactly that state: it is what the
   * model calls when it believes a capability exists and cannot see it, and it
   * is reachable only when the model asks by keyword. Filtering here would make
   * a mis-firing predicate unrecoverable at runtime — the same argument that
   * keeps tool_search itself unhideable in isToolAvailable(). So the gate is NOT
   * universal: a hidden tool is still findable by keyword, and calling it
   * returns that tool's own clear "not configured" error rather than silence.
   */
  search(query: string, maxResults = 5): ToolDefinition[] {
    const queryLower = query.toLowerCase().trim();
    const words = queryLower.split(/[\s,]+/).filter(Boolean);
    if (words.length === 0) return [];

    // A query that names tools exactly ("gmail_read" or "gmail_read, gmail_send")
    // loads those and nothing else: each tool loaded is a schema the model then
    // carries, so the four best keyword neighbours are cost with no use.
    const named = words.map((w) => this.tools.get(w)?.tool).filter((t): t is ToolDefinition => !!t);
    if (named.length > 0) return [...new Set(named)].slice(0, maxResults);

    const scored: { tool: ToolDefinition; score: number }[] = [];

    for (const entry of this.tools.values()) {
      let score = 0;
      const nameLower = entry.tool.name.toLowerCase();
      const descLower = entry.tool.description.toLowerCase();
      const tagsLower = entry.tags.map((t) => t.toLowerCase());
      const hintLower = entry.searchHint.toLowerCase();

      if (queryLower === nameLower) score += 100;
      for (const word of words) {
        if (word === nameLower) score += 50;
        else if (isNearMissName(word, nameLower)) score += 40;
        else if (nameLower.includes(word)) score += 3;
        if (tagsLower.some((t) => t === word)) score += 5;
        else if (tagsLower.some((t) => t.includes(word))) score += 2;
        if (hintLower.includes(word)) score += 2;
        if (descLower.includes(word)) score += 1;
      }

      if (score > 0) scored.push({ tool: entry.tool, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxResults).map((s) => s.tool);
  }

  /** Test-only helper. Drops every entry. Production code never calls this. */
  _resetForTesting(): void {
    this.tools.clear();
  }
}

/** A tool's provenance as registered: the code-free half of its fingerprint. */
export function provenanceOf(opts?: RegisterOptions): string {
  return `${opts?.sourceFingerprint ?? "registry-inline"}\n${opts?.mcpSource ?? ""}`;
}

export function implementationFingerprintFor(tool: ToolDefinition, opts?: RegisterOptions): string {
  const source = [
    tool.name,
    String(tool.execute),
    typeof tool.effect === "function" ? String(tool.effect) : JSON.stringify(tool.effect ?? null),
    provenanceOf(opts),
  ].join("\n");
  return createHash("sha256").update(source).digest("hex");
}

/**
 * Process-wide singleton. Both `src/tools/registry-build.ts` and
 * `src/tools/tool-search.ts` consume this instance — there is no second
 * `new UnifiedToolRegistry()` anywhere outside this file.
 */
export const unifiedRegistry: UnifiedToolRegistry = new UnifiedToolRegistry();
