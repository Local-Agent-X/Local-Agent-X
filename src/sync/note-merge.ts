import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { PERSONALITY_FILES } from "../memory/personality.js";

// How a memory note (memory/*.md) pulled from the sync repo is merged with
// this machine's copy.
//
// The merge used to be a union of lines (mirror.ts unionMerge): every line in
// either copy was kept. A line changed on one machine stayed beside its old
// version, and a line deleted on one machine came back from the other's copy,
// so nothing could ever be removed. USER.md grew to four Name lines and hit its
// 8,000-character cap (2026-12-12), after which no profile write could land.
//
// Now each side's changes are measured against the base: the note as the sync
// repo held it when this machine last pushed or pulled it. A line the other
// machine removed is removed here, a line it added is added beside its
// neighbour, and this machine's own edits stand. With no base on record (the
// first sync after this landed, or a note never synced) the merge stays a
// union: without a base, a line missing on one side may be the other side's
// addition, and nothing is dropped on a guess.

function baseFile(dataDir: string, note: string): string {
  return join(dataDir, "sync-state", "memory-base", note);
}

/** The note as the sync repo held it at this machine's last push or pull; null when none is on record. */
export function readNoteBase(dataDir: string, note: string): string | null {
  const file = baseFile(dataDir, note);
  return existsSync(file) ? readFileSync(file, "utf-8") : null;
}

/** Record what the sync repo holds for a note, once this machine's copy has taken it in. */
export function recordNoteBase(dataDir: string, note: string, content: string): void {
  const file = baseFile(dataDir, note);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf-8");
}

/** Forget a note's base when the note leaves both sides. */
export function forgetNoteBase(dataDir: string, note: string): void {
  rmSync(baseFile(dataDir, note), { force: true });
}

const key = (line: string): string => line.trim();
const keysOf = (lines: string[]): Set<string> => new Set(lines.map(key).filter(Boolean));

// "- Name: Peter" → "name". A profile file holds one value per such field.
const SCALAR = /^-\s+([^:\n]+?)\s*:/;
const fieldOf = (line: string): string | null => SCALAR.exec(line.trim())?.[1].trim().toLowerCase() ?? null;
const PROFILE_NOTES = new Set(Object.values(PERSONALITY_FILES));

/**
 * Merge the repo's copy of a note into this machine's, given the base both
 * started from (readNoteBase). `unionFallback` is the merge used with no base.
 */
export function mergeNote(args: {
  note: string;
  base: string | null;
  local: string;
  remote: string;
  unionFallback: (local: string, remote: string) => string;
}): string {
  const { note, base, local, remote } = args;
  if (base === null) return args.unionFallback(local, remote);
  if (remote === base || remote === local) return local;
  if (local === base) return remote;

  const baseKeys = keysOf(base.split("\n"));
  const remoteLines = remote.split("\n");
  const remoteKeys = keysOf(remoteLines);
  // The other machine's deletions: base lines its copy no longer holds.
  const result = local.split("\n").filter((l) => !key(l) || remoteKeys.has(key(l)) || !baseKeys.has(key(l)));

  // A profile field this machine set since the base keeps this machine's value.
  const localSetFields = new Set(
    result.filter((l) => !baseKeys.has(key(l))).map(fieldOf).filter((f): f is string => f !== null),
  );
  const isProfile = PROFILE_NOTES.has(note);

  // The other machine's additions, each placed after the nearest line above it
  // in the other copy that this copy also holds (at the top when none is).
  const held = keysOf(result);
  let anchorAt = -1;
  for (const line of remoteLines) {
    const k = key(line);
    if (!k) continue;
    const at = result.findIndex((l) => key(l) === k);
    if (held.has(k)) { anchorAt = at; continue; }
    if (baseKeys.has(k)) continue; // this machine deleted it
    const field = fieldOf(line);
    if (isProfile && field && localSetFields.has(field)) continue;
    anchorAt += 1;
    result.splice(anchorAt, 0, line);
    held.add(k);
  }
  return result.join("\n");
}
