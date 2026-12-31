/**
 * Summaries written ahead of the line they are needed at.
 *
 * A history summary takes seconds to a minute, and it used to be written at
 * the moment a line was crossed, with the user waiting. Once a conversation is
 * past prepareSummaryAtTokens (compaction-policy.ts) its next summary is
 * written in the background instead, and kept here: not applied, not saved.
 * When the line is reached the finished text is swapped in. The line does not
 * move, and without a usable summary here the summary is written there and
 * then, as before.
 *
 * Two places use it, each with its own cut and its own test of whether what
 * was prepared still fits the rows it was made from:
 *   between messages  checkpoint-history.ts (prepareCheckpoint)
 *   mid-task          canonical-loop/turn-loop/compact-summary-ahead.ts
 *
 * In memory only: a restart forgets it, and the line is met as before.
 */
import type { ProviderId } from "../providers/provider-ids.js";
import { createLogger } from "../logger.js";

const logger = createLogger("context-manager.prepared-summary");

/**
 * When a chat on each provider may have its summary written ahead. "mid-task":
 * the provider takes another request while the turn's own is running.
 * "idle-only": it may serve one request at a time, so a summary would stand in
 * the turn's way; it is written between turns, and given up when one starts.
 */
export const SUMMARY_AHEAD: Record<ProviderId, "mid-task" | "idle-only"> = {
  codex: "mid-task",
  xai: "mid-task",
  openai: "mid-task",
  anthropic: "mid-task",
  "anthropic-api": "mid-task",
  gemini: "mid-task",
  "ollama-cloud": "mid-task",
  local: "idle-only",
  // Any endpoint the user typed in: how many requests it takes is unknown.
  custom: "idle-only",
};

/** Whether a summary may be written beside a turn running on `provider`. One
 *  that is not named is treated as one that serves a request at a time. */
export function writesAheadMidTask(provider: string | null | undefined): boolean {
  return !!provider && (SUMMARY_AHEAD as Record<string, string>)[provider] === "mid-task";
}

export interface PreparedSummary<Cut> {
  /** What it was made from, for its owner to check before using it. */
  cut: Cut;
  /** The summary, once it is written. */
  text?: string;
  /** Settles with the summary, or null when none came. Never rejects. */
  written: Promise<string | null>;
}

interface Entry<Cut> extends PreparedSummary<Cut> {
  stop: AbortController;
}

const MAX_KEPT = 500;
const switchedOff = (): boolean => process.env.LAX_LLM_COMPACTION === "0";

/** One prepared summary per key (a chat, an op), the oldest-touched dropped when full. */
export class PreparedSummaries<Cut> {
  private readonly entries = new Map<string, Entry<Cut>>();

  constructor(private readonly max = MAX_KEPT) {}

  /** The key's summary, finished or still being written. */
  get(key: string): PreparedSummary<Cut> | null {
    const entry = this.entries.get(key);
    if (!entry || entry.stop.signal.aborted || switchedOff()) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  /**
   * Start writing the key's summary, in place of any it had. `onFailed` runs
   * once if none comes back; not when it was given up (drop, or `signal`).
   * Null when summaries are switched off.
   */
  start(
    key: string,
    cut: Cut,
    write: (signal: AbortSignal) => Promise<string | null>,
    opts: { signal?: AbortSignal; onFailed?: () => void } = {},
  ): PreparedSummary<Cut> | null {
    if (switchedOff() || opts.signal?.aborted) return null;
    this.drop(key);
    const stop = new AbortController();
    const { signal } = stop;
    const finish = async (): Promise<string | null> => {
      let text: string | null = null;
      try {
        text = await write(signal);
      } catch (e) {
        logger.warn(`a summary written ahead failed: ${(e as Error).message}`);
      }
      if (text && !signal.aborted) return (entry.text = text);
      if (this.entries.get(key) === entry) this.entries.delete(key);
      if (!signal.aborted) opts.onFailed?.();
      return null;
    };
    const entry: Entry<Cut> = { cut, stop, written: Promise.resolve(null) };
    this.entries.set(key, entry);
    // Given up while it is being written; one already written is kept.
    opts.signal?.addEventListener("abort", () => { if (!entry.text) stop.abort(); }, { once: true });
    entry.written = finish();
    while (this.entries.size > this.max) this.drop(this.entries.keys().next().value as string);
    return entry;
  }

  /** Forget the key's summary, and stop writing it. */
  drop(key: string): void {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    entry?.stop.abort();
  }
}
