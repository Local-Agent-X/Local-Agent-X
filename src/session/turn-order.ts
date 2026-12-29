/**
 * The order of a chat's messages that are not running yet.
 *
 * A message replaces the turn that ran when it was sent (turn-lock.ts), never
 * one sent just before it: with both being prepared, the second would find the
 * first's turn on the slot and cut it off before it answered. So a turn first
 * waits for those ahead of it that had not taken the slot when it came in.
 */
import { onTurnRelease } from "./turn-lock.js";

interface PlaceInLine { tookSlot: boolean; over: Promise<void> }

const lines = new Map<string, Set<PlaceInLine>>();

export interface TurnInLine {
  /** Settles once every turn ahead of this one has ended. */
  ahead(): Promise<void>;
  /** The turn holds the slot now: it is over when it gives it back. */
  tookSlot(): void;
  /** The turn ended, or never came. */
  left(): void;
}

export function joinLine(sessionId: string): TurnInLine {
  const line = lines.get(sessionId) ?? new Set<PlaceInLine>();
  lines.set(sessionId, line);
  const before = [...line].filter((place) => !place.tookSlot).map((place) => place.over);
  let end = () => {};
  const place: PlaceInLine = { tookSlot: false, over: new Promise<void>((resolve) => { end = resolve; }) };
  line.add(place);
  const left = () => {
    end();
    line.delete(place);
    if (line.size === 0 && lines.get(sessionId) === line) lines.delete(sessionId);
  };
  return {
    ahead: async () => { if (before.length > 0) await Promise.all(before); },
    tookSlot: () => { place.tookSlot = true; onTurnRelease(sessionId, left); },
    left,
  };
}
