/**
 * The op index's facts about settled ops, kept on disk between runs.
 *
 * A settled op never changes (the state machine has no transition out of a
 * finished state), yet every start re-read all of them to rebuild the index:
 * 6,399 records and 418 MB of JSON on the owner's machine (2026-12-02). A page
 * that asked the index while that pass was still running paid for the rest of
 * it on its own request, which held the server for 1.9 s while the window was
 * loading. With this file, a start reads only the ops that are new or still
 * open. The file is per machine (sync copies only named files) and versioned
 * by what the index keeps, so a build that keeps different facts starts over.
 */
import { readFileSync } from "node:fs";
import { createLogger } from "../logger.js";
import { atomicWriteFileSync } from "../util/json-store.js";

const logger = createLogger("ops.op-index-cache");

/** One settled op as the index saw it: its record's size and mtime, and what the index keeps. */
export interface PersistedOpEntry<T> { mtimeMs: number; size: number; value: T }

/** Where the index loads its settled ops from at start, and saves them to as more settle. */
export interface OpIndexPersistence<T> {
  load(): Iterable<[string, PersistedOpEntry<T>]>;
  save(entries: Iterable<[string, PersistedOpEntry<T>]>): void;
}

function isEntry(raw: unknown): raw is PersistedOpEntry<unknown> {
  if (!raw || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  return Number.isFinite(e.mtimeMs) && Number.isFinite(e.size) && !!e.value && typeof e.value === "object";
}

/** The index's file at `path`. A missing, unreadable or other-version file loads as empty. */
export function opIndexFile<T>(path: string, version: string): OpIndexPersistence<T> {
  return {
    load() {
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(path, "utf-8")); } catch { return []; } // none yet, or torn: read the store
      const file = raw as { version?: unknown; entries?: unknown };
      if (file?.version !== version || !file.entries || typeof file.entries !== "object") return [];
      return Object.entries(file.entries as Record<string, unknown>)
        .filter((pair): pair is [string, PersistedOpEntry<T>] => isEntry(pair[1]));
    },
    save(entries) {
      try {
        atomicWriteFileSync(path, JSON.stringify({ version, entries: Object.fromEntries(entries) }));
      } catch (e) {
        logger.warn(`[op-index] could not save the index (${(e as Error).message}); the next start reads the store again`);
      }
    },
  };
}
