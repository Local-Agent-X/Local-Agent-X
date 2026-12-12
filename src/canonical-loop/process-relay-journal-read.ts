/**
 * Reading a process relay journal (process-relay-journal.ts) without
 * re-verifying what this process already verified.
 *
 * A worker appends one record per streamed text fragment, and both the worker
 * (to append) and the server (to acknowledge) read the journal under the op's
 * lock. Verifying every line on every read made each locked step grow with the
 * run: by a few hundred records the two sides held the lock long enough that a
 * write timed out and the run failed ("process relay operation lock is busy").
 *
 * Here a read checks that the bytes verified last time are still the same
 * bytes (one SHA-256 over them, so an edit anywhere in the file still fails the
 * read the way a full verification would) and verifies only the lines after
 * them, chained from the last verified MAC. Anything else (a different file
 * at the path, a shorter file, a changed prefix) falls back to verifying all of it.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import {
  verifyRelayGeneration,
  verifyRelayRecord,
  type ProcessRelayRecord,
  type SealedProcessRelayGeneration,
} from "./process-relay-contract.js";

export interface VerifiedRelayJournal {
  sealedGeneration: SealedProcessRelayGeneration;
  records: ProcessRelayRecord[];
}

interface VerifiedPrefix extends VerifiedRelayJournal {
  fileId: string;
  bytes: number;
  digest: string;
}

/** Journals of runs still in flight; a finished run's is dropped at cleanup. */
const MAX_CACHED_JOURNALS = 32;
const verified = new Map<string, VerifiedPrefix>();

/**
 * The journal at `path`, every record verified. `expectedPath` names where a
 * generation's journal must live, so a journal copied to another op's folder
 * is refused.
 */
export function readVerifiedRelayJournal(
  path: string,
  expectedPath: (sealed: SealedProcessRelayGeneration) => string,
): VerifiedRelayJournal {
  const raw = readFileSync(path);
  if (raw.length === 0 || raw[raw.length - 1] !== 0x0a) throw new Error("partial process relay journal tail");
  const fileId = identityOf(path);
  const known = verified.get(path);
  const reusable = known && known.fileId === fileId && raw.length >= known.bytes
    && digestOf(raw, known.bytes) === known.digest;
  const result = reusable
    ? extend(known, raw)
    : verifyWhole(raw, path, expectedPath);
  remember(path, { ...result, fileId, bytes: raw.length, digest: digestOf(raw, raw.length) });
  return { sealedGeneration: result.sealedGeneration, records: result.records };
}

/** Forget a journal this process verified (it was removed or replaced). */
export function forgetVerifiedRelayJournal(path: string): void {
  verified.delete(path);
}

function verifyWhole(
  raw: Buffer,
  path: string,
  expectedPath: (sealed: SealedProcessRelayGeneration) => string,
): VerifiedRelayJournal {
  const lines = raw.toString("utf8").split("\n").filter(Boolean);
  if (lines.length === 0) throw new Error("empty process relay journal");
  const sealedGeneration = verifyRelayGeneration(JSON.parse(lines[0]));
  if (path !== expectedPath(sealedGeneration)) throw new Error("process relay generation path mismatch");
  return { sealedGeneration, records: verifyLines(lines.slice(1), sealedGeneration, []) };
}

function extend(known: VerifiedPrefix, raw: Buffer): VerifiedRelayJournal {
  if (raw.length === known.bytes) return { sealedGeneration: known.sealedGeneration, records: known.records };
  const lines = raw.subarray(known.bytes).toString("utf8").split("\n").filter(Boolean);
  return {
    sealedGeneration: known.sealedGeneration,
    records: verifyLines(lines, known.sealedGeneration, known.records),
  };
}

/** `lines` follow `prior`: each is verified at its cursor and chained to the MAC before it. */
function verifyLines(
  lines: string[],
  sealed: SealedProcessRelayGeneration,
  prior: readonly ProcessRelayRecord[],
): ProcessRelayRecord[] {
  const records = [...prior];
  let previousMac = records.at(-1)?.mac ?? sealed.mac;
  for (const line of lines) {
    const record = verifyRelayRecord(JSON.parse(line), sealed.generation, records.length + 1, previousMac);
    records.push(record);
    previousMac = record.mac;
  }
  return records;
}

function digestOf(raw: Buffer, bytes: number): string {
  return createHash("sha256").update(raw.subarray(0, bytes)).digest("hex");
}

/** The file's identity, so a journal deleted and written again at the same path is read afresh. */
function identityOf(path: string): string {
  const stat = statSync(path, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function remember(path: string, entry: VerifiedPrefix): void {
  verified.delete(path);
  verified.set(path, entry);
  if (verified.size > MAX_CACHED_JOURNALS) verified.delete(verified.keys().next().value as string);
}
