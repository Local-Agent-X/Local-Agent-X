import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MARKER } from "./chat-evidence.js";
import type { CompactionResult } from "./types.js";

export interface SessionRow {
  kind?: string;
  /** A checkpoint row's summary, and how many messages from the start it covers. */
  summary?: string;
  coversThrough?: number;
}

/** Reads the persisted JSONL rows of one isolated session; missing file = no rows. */
export function readSessionRows(dataDir: string, sessionId: string): SessionRow[] {
  const path = join(dataDir, "sessions", `${sessionId}.jsonl`);
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as SessionRow);
  } catch {
    return [];
  }
}

const checkpointOf = (rows: SessionRow[]) => rows.findLast((row) => row.kind === "checkpoint");

/** The summary a compact stored beside the messages it covers. */
export function readPersistedSummary(rows: SessionRow[]): string | null {
  return checkpointOf(rows)?.summary ?? null;
}

export function persistedMessageCount(rows: SessionRow[]): number {
  return rows.filter((row) => row.kind === "msg").length;
}

export function compactionEvidence(
  rows: SessionRow[],
  ok: boolean,
  backgroundRequests: number,
  persistedMessages: number,
): CompactionResult {
  const summary = readPersistedSummary(rows);
  const covers = checkpointOf(rows)?.coversThrough ?? 0;
  const kept = persistedMessageCount(rows);
  return {
    ok,
    backgroundRequests,
    persistedMessageCount: persistedMessages,
    persistedSummary: summary !== null,
    coversOlderMessages: covers > 0 && covers < kept,
    keepsEveryMessage: kept === persistedMessages,
    summaryContainsMarker: summary?.includes(MARKER) ?? false,
  };
}
