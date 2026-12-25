import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { ensureDurableDirectory, fsyncDirectory } from "./durable-directory.js";
import { acquireFolderLock } from "./folder-lock.js";

const LOCK_WAIT_MS = 500;

export interface DurableJsonlAppend<T> {
  rows: T[];
  value: T | null;
  appended: boolean;
}

/** Repair a torn/invalid tail, derive the next row from valid frames, append,
 * and fsync. The adjacent lock serializes files shared by multiple op locks. */
export function updateDurableJsonl<T>(
  path: string,
  validate: (value: unknown) => value is T,
  build: (rows: readonly T[]) => T | null,
): DurableJsonlAppend<T> {
  return withAdjacentFileLock(path, () => {
    const rows = repairAndRead(path, validate);
    const value = build(rows);
    if (!value) return { rows, value: null, appended: false };
    appendAndSync(path, JSON.stringify(value) + "\n");
    return { rows: [...rows, value], value, appended: true };
  });
}

export function readDurableJsonl<T>(
  path: string,
  validate: (value: unknown) => value is T,
): T[] {
  if (!existsSync(path)) return [];
  return withAdjacentFileLock(path, () => repairAndRead(path, validate));
}

/** Fast path after a caller verified file size against a repaired, fsynced
 * cache while holding its own authority lock. */
export function appendKnownGoodJsonl(path: string, value: unknown): void {
  withAdjacentFileLock(path, () => appendAndSync(path, JSON.stringify(value) + "\n"));
}

function repairAndRead<T>(path: string, validate: (value: unknown) => value is T): T[] {
  if (!existsSync(path)) return [];
  const bytes = readFileSync(path);
  const rows: T[] = [];
  let frameStart = 0;
  let validBytes = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x0a) continue;
    const text = bytes.subarray(frameStart, i).toString("utf-8").trim();
    if (text) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (!validate(parsed)) break;
        rows.push(parsed);
      } catch { break; }
    }
    validBytes = i + 1;
    frameStart = i + 1;
  }
  if (validBytes !== bytes.length) {
    truncateSync(path, validBytes);
    const fd = openSync(path, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  return rows;
}

function appendAndSync(path: string, line: string): void {
  ensureDurableDirectory(dirname(path));
  const created = !existsSync(path);
  const fd = openSync(path, "a", 0o600);
  try {
    const bytes = Buffer.from(line);
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error("durable JSONL append made no progress");
      offset += written;
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
  if (created) fsyncDirectory(dirname(path));
}

/** Run `fn` holding the lock beside `path` (`<path>.lock`), across processes:
 *  a read-modify-write of a file two processes share. A lock whose owner
 *  process is gone is reclaimed; a live one is waited on briefly, then this
 *  throws rather than run `fn` unlocked. */
export function withAdjacentFileLock<T>(path: string, fn: () => T): T {
  ensureDurableDirectory(dirname(path));
  const release = acquireFolderLock(`${path}.lock`, LOCK_WAIT_MS);
  if (!release) throw new Error(`durable JSONL lock timeout: ${path}`);
  try { return fn(); } finally { release(); }
}
