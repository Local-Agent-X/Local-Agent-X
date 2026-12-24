/**
 * Local Agent X — Memory Consolidation
 *
 * Analogous to sleep consolidation in the brain: groups related facts,
 * merges duplicates, and detects reinforcement and contradictions.
 *
 * Runs nightly at 3 AM or on demand. Persists consolidation history to
 * ~/.lax/consolidation-log.json.
 *
 * Helpers split into ./memory-consolidation/* — this file owns the
 * singleton, the consolidate() cycle, and the history persistence.
 *
 * Note: this pass no longer "promotes" facts to a separate long-term store.
 * The Facts DB (src/memory/index-facts.ts) IS long-term storage; facts land
 * there directly via the agent's `remember` tool. `promotedCount` in the
 * report is now a count of recurring-fact clusters surfaced, kept for the
 * reflection-history shape.
 *
 * Nor does it write entity pages. It reads today's daily log, which is
 * transient text that never enters the Facts DB, and an entity page is
 * rebuilt from the Facts DB alone (updateEntityPage in ../../index-forget.ts),
 * where every line carries its fact's source label. The pipeline's reflect
 * stage is the rebuild (consolidation-pipeline.ts).
 */

import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "../../../util/json-store.js";
import {
  logPath,
  type ConsolidationLogEntry,
  type ConsolidationReport,
  type FactEntry,
  type MergedFact,
} from "./types.js";
import { ensureMemoryDir, textSimilarity } from "./utils.js";
import { slugify } from "../../utils.js";
import { loadTodayFacts } from "./load-facts.js";
import { countContradictions, getPromotionCandidates, mergeRelatedFacts } from "./analyze.js";

export type { FactEntry, MergedFact, ConsolidationReport } from "./types.js";

export class MemoryConsolidator {
  private static instance: MemoryConsolidator;
  private history: ConsolidationLogEntry[];

  private constructor() {
    ensureMemoryDir();
    this.history = this.loadHistory();
  }

  static getInstance(): MemoryConsolidator {
    if (!MemoryConsolidator.instance) {
      MemoryConsolidator.instance = new MemoryConsolidator();
    }
    return MemoryConsolidator.instance;
  }

  // ── Main consolidation cycle ─────────────────────────────

  consolidate(): ConsolidationReport {
    const facts = loadTodayFacts();
    const grouped = this.groupByEntity(facts);
    const mergedResults: MergedFact[] = [];
    let contradictionsFound = 0;

    // Merge duplicates within each entity group
    for (const [, group] of grouped) {
      const merged = mergeRelatedFacts(group);
      mergedResults.push(...merged);
    }

    // Also merge ungrouped facts (no entity)
    const ungrouped = facts.filter((f) => !f.entity);
    if (ungrouped.length > 1) {
      mergedResults.push(...mergeRelatedFacts(ungrouped));
    }

    // Detect reinforcing facts — increase confidence
    for (const [, group] of grouped) {
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          const sim = textSimilarity(group[i].content, group[j].content);
          if (sim > 0.3 && sim < 0.7) {
            // Reinforcing but not duplicate — boost confidence
            group[i].confidence = Math.min(1, group[i].confidence + 0.1);
            group[j].confidence = Math.min(1, group[j].confidence + 0.1);
          }
        }
      }
    }

    // Simple contradiction detection within groups
    for (const [, group] of grouped) {
      contradictionsFound += countContradictions(group);
    }

    // Surface recurring-fact clusters for the report (≥3 occurrences). No
    // longer triggers a promotion — the Facts DB already holds them.
    const candidates = getPromotionCandidates();
    const promoted = candidates.map((f) => f.content);

    const report: ConsolidationReport = {
      mergedCount: mergedResults.length,
      promotedCount: promoted.length,
      contradictionsFound,
      timestamp: Date.now(),
    };

    // Persist
    const logEntry: ConsolidationLogEntry = {
      report,
      promotedFacts: promoted,
      mergedPairs: mergedResults.map((m) => ({
        from: m.original.map((o) => o.content),
        to: m.merged,
      })),
    };
    this.history.push(logEntry);
    this.saveHistory();

    return report;
  }

  // ── Pass-through wrappers preserving the public class surface ────

  mergeRelatedFacts(facts: FactEntry[]): MergedFact[] {
    return mergeRelatedFacts(facts);
  }

  getPromotionCandidates(): FactEntry[] {
    return getPromotionCandidates();
  }

  // ── Private helpers ───────────────────────────────────────

  private groupByEntity(facts: FactEntry[]): Map<string, FactEntry[]> {
    const groups = new Map<string, FactEntry[]>();
    for (const fact of facts) {
      if (!fact.entity) continue;
      const key = slugify(fact.entity);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(fact);
    }
    return groups;
  }

  private loadHistory(): ConsolidationLogEntry[] {
    try {
      if (existsSync(logPath())) {
        return JSON.parse(readFileSync(logPath(), "utf-8"));
      }
    } catch {
      // Corrupt file — start fresh
    }
    return [];
  }

  private saveHistory(): void {
    // Keep last 90 entries to prevent unbounded growth
    const trimmed = this.history.slice(-90);
    atomicWriteFileSync(logPath(), JSON.stringify(trimmed, null, 2));
  }
}
