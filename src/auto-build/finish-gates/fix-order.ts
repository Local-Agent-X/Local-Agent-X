/**
 * How a finish round's fix chunks are scheduled: worst first, side by side
 * where they name different files, and which of them the finish checks' time
 * limit may leave unbuilt.
 *
 * Shop Helper's finish (2026-11-29) built its fix chunks one at a time, the
 * failing scenarios first and one chunk of seventeen findings next, and its
 * time ran out with three chunks not started: a critical (a second empty store
 * made offline) and two highs among them. The owner's ruling, the same day:
 * the time limit does not leave a critical or high finding unfixed.
 */
import type { ParsedChunk } from "../plan-parser.js";

const SEVERITIES = ["critical", "high", "medium", "low"] as const;

/** A fix chunk's worst finding, 0 (critical) to 3 (low). A chunk for failing
 *  held-out scenarios ranks as high: the app does not do what its spec says. */
export function worstSeverity(chunk: Pick<ParsedChunk, "slice" | "scenarios">): number {
  let worst = chunk.scenarios && chunk.scenarios !== "—" ? 1 : SEVERITIES.length - 1;
  for (const m of chunk.slice.matchAll(/^- \[(critical|high|medium|low)\]/gm)) {
    worst = Math.min(worst, SEVERITIES.indexOf(m[1] as (typeof SEVERITIES)[number]));
  }
  return worst;
}

/** A fix chunk the time limit never leaves unbuilt: a critical or high finding, or failing scenarios. */
export function mustFinish(chunk: Pick<ParsedChunk, "slice" | "scenarios">): boolean {
  return worstSeverity(chunk) <= 1;
}

/** Worst first; the order chunks were written in otherwise. */
export function worstFirst<T extends Pick<ParsedChunk, "slice" | "scenarios">>(chunks: readonly T[]): T[] {
  return chunks.map((c, i) => ({ c, i })).sort((a, b) => worstSeverity(a.c) - worstSeverity(b.c) || a.i - b.i).map(({ c }) => c);
}

/** File extensions read as a path in a finding. */
const FILE = String.raw`[\w.-]+\.(?:tsx?|jsx?|mjs|cjs|json|rules|css|html|md|py|go|rs|kt|swift|dart|yaml|yml|toml)`;
const PATH = new RegExp(String.raw`(?<![\w/.-])((?:[\w.-]+/)*${FILE})(?![\w/-])`, "g");

/**
 * The files a fix chunk's findings name ("src/data/owner.ts:35",
 * "firestore.rules"), as its footprint: chunks that name different files build
 * side by side, and one that names none builds alone (conflict-graph.ts). A
 * fix that also touches a file it did not name is caught at merge-back, where
 * conflicting siblings are reconciled.
 */
export function namedFiles(slice: string): string[] {
  const found = new Set<string>();
  for (const m of slice.matchAll(PATH)) found.add(m[1].replace(/^\.\//, ""));
  return [...found];
}
