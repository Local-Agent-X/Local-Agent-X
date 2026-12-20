/**
 * Which figures of a deliverable have been checked, kept across restarts: what
 * "check the rest" reads. A routine check covers a sample (figure-inventory.ts
 * routineSampleSize), and the note says how many; when the user asks for the
 * rest, the ones on record here are skipped.
 *
 * A record belongs to the file as it was when it was checked (its size and
 * mtime). A file changed since by anyone but the check's own correction has
 * figures nobody checked, so its record no longer counts. The correction's own
 * edit moves the record along with it (`followCorrection`).
 *
 * A figure the verifier looked at and found no source for is kept as
 * "unverified": the note counts it apart from the ones that matched, and "check
 * the rest" does not send it out again (a plan's own targets have no source to
 * find; live 2026-12-11 eight of nine were that, and the note said "they match").
 *
 * A figure a session's own command printed is kept as "computed". Which numbers
 * a command printed is known only in memory, to the session that ran it
 * (data-lineage/command-numbers.ts), so before this record a restart, or the
 * chat an agent reports to, saw the same figures as unchecked and sent them out
 * again: live 2026-12-20, after a restart, the chat re-sent the figures of
 * thirty-five experiment write-ups that the agents had already settled.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { atomicWriteFileSync } from "../util/json-store.js";
import { figureFileKey } from "./figure-check-note.js";
import { artifactSignature } from "./verification-spend.js";

/** How a figure came out: matched, did not match, no source could be found, or
 *  a command the session ran printed it (no outside source to check it against). */
export type FigureResult = boolean | "unverified" | "computed";

interface FileRecord {
  signature: string;
  /** Figure id → how it came out when it was checked. */
  checked: Record<string, FigureResult>;
}

const ledgerPath = () => join(getLaxDir(), "figure-checks.json");

function load(): Record<string, FileRecord> {
  try {
    if (!existsSync(ledgerPath())) return {};
    const parsed = JSON.parse(readFileSync(ledgerPath(), "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, FileRecord> : {};
  } catch {
    return {}; // A torn or hand-edited file is no record: the next check starts over.
  }
}

function save(all: Record<string, FileRecord>): void {
  mkdirSync(dirname(ledgerPath()), { recursive: true });
  atomicWriteFileSync(ledgerPath(), JSON.stringify(all));
}

/** The figures checked in this file as it is now, each with whether it matched
 *  (empty when the file changed since). One that did not match stays open: the
 *  next check takes it first, which is how a correction is proved. */
export function figureLedger(path: string): Map<string, FigureResult> {
  const record = load()[figureFileKey(path)];
  if (!record || record.signature !== artifactSignature(path)) return new Map();
  return new Map(Object.entries(record.checked));
}

/** Record figures a check settled, for the file as it is now. An "unverified"
 *  or "computed" never replaces a match or a mismatch already on record, and a
 *  "computed" never replaces an "unverified": a figure that did not match stays
 *  open until a check settles it. */
export function recordCheckedFigures(path: string, results: Map<string, FigureResult>): void {
  if (results.size === 0) return;
  const signature = artifactSignature(path);
  if (signature === null) return;
  const all = load();
  const key = figureFileKey(path);
  const prior = all[key]?.signature === signature ? all[key].checked : {};
  const fresh = [...results].filter(([id, r]) => typeof r === "boolean" || prior[id] === undefined || (r === "unverified" && prior[id] === "computed"));
  all[key] = { signature, checked: { ...prior, ...Object.fromEntries(fresh) } };
  save(all);
}

/** The check's own correction rewrote the file: its record carries over. The
 *  corrected figures stay marked as not matching until a check confirms them. */
export function followCorrection(path: string): void {
  const signature = artifactSignature(path);
  const all = load();
  const key = figureFileKey(path);
  if (!all[key] || signature === null) return;
  all[key] = { ...all[key], signature };
  save(all);
}
