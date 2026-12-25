/**
 * How old a re-indexed chunk is. A changed file gets new chunk rows, and a new
 * row stamped "now" made recall present a 90-day-old fact as "just now". Every
 * index write takes its clocks from here.
 *
 * `age` (chunks.updated_at) is what recall shows. A chunk keeps the clock of
 * the content it already held, the oldest when it held several:
 *   - the same text keeps its clock;
 *   - content only moved between chunks (a file cut a new way, a section that
 *     slid down) keeps its clock;
 *   - content added to an old chunk leaves the chunk as old as it was. Not only
 *     at the end: an entity page lists its newest fact first;
 *   - an edited or new chunk is new.
 * One chunk has one clock, so a fact added inside an old chunk reads as old as
 * the chunk; a caution shown too early beats an old fact shown as fresh.
 *
 * `changed` (chunks.changed_at) is when content was last added to the chunk,
 * for readers that want what is new (extract.ts): moving content is no change,
 * adding to an old chunk is.
 */
import type { Chunk } from "./types.js";
import { HEADING_LINE } from "./chunk-documents.js";

export interface PriorChunk {
  hash: string | null;
  text: string;
  age: number;
  changed: number;
}

export interface ChunkClock { age: number; changed: number }

/** Lines that carry content. A heading or a rule can recur over new facts, so
 *  neither says anything about their age. */
function contentLines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter((l) => /[\p{L}\p{N}]/u.test(l) && !HEADING_LINE.test(l));
}

function oldest(matches: readonly PriorChunk[]): ChunkClock {
  return {
    age: Math.min(...matches.map((p) => p.age)),
    changed: Math.max(...matches.map((p) => p.changed)),
  };
}

/** The clock of each chunk of `next`, given every chunk the path had and every
 *  chunk it will have. */
export function chunkClocks(prior: readonly PriorChunk[], next: readonly Chunk[], source: string, now: number): (chunk: Chunk) => ChunkClock {
  const byHash = new Map<string, PriorChunk[]>();
  for (const p of prior) if (p.hash) byHash.set(p.hash, [...(byHash.get(p.hash) ?? []), p]);
  // A repeated line means something in a document and nothing in a chat, where
  // "[user] continue" opens many exchanges: there only whole text counts.
  const derived = source === "session" || source === "import" ? wholeTextClock(prior, now) : lineClock(prior, next, now);
  return (chunk) => {
    const same = byHash.get(chunk.hash);
    return same ? oldest(same) : derived(chunk);
  };
}

function wholeTextClock(prior: readonly PriorChunk[], now: number): (chunk: Chunk) => ChunkClock {
  const texts = prior.map((p) => ({ p, text: p.text.trim() })).filter(({ text }) => text);
  return (chunk) => {
    const held = texts.filter(({ text }) => chunk.text.includes(text)).map(({ p }) => p);
    return held.length ? { age: oldest(held).age, changed: now } : { age: now, changed: now };
  };
}

function lineClock(prior: readonly PriorChunk[], next: readonly Chunk[], now: number): (chunk: Chunk) => ChunkClock {
  const nextLines = new Set(next.flatMap((c) => contentLines(c.text)));
  const holders = new Map<string, PriorChunk[]>();
  /** Prior chunks that lost a line: an added line there is an edit. */
  const lostLine = new Set<PriorChunk>();
  for (const p of prior) {
    contentLines(p.text).forEach((line, i) => {
      const held = holders.get(line);
      if (held) held.push(p); else holders.set(line, [p]);
      // A window opens mid-line, so its first line may be the tail of one.
      if (!nextLines.has(line) && !(i === 0 && endsSome(nextLines, line))) lostLine.add(p);
    });
  }
  return (chunk) => {
    const known: PriorChunk[] = [];
    let added = false;
    const lines = contentLines(chunk.text);
    if (lines.length === 0) {
      // Only a heading: as old as the chunk that held it.
      const held = prior.filter((p) => p.text.includes(chunk.text.trim()));
      return held.length ? oldest(held) : { age: now, changed: now };
    }
    lines.forEach((line, i) => {
      const held = holders.get(line);
      if (held) known.push(...held);
      else if (i > 0 || !endsSome(holders.keys(), line)) added = true;
    });
    if (!added && known.length) return oldest(known);
    const intact = known.filter((p) => !lostLine.has(p));
    return intact.length ? { age: oldest(intact).age, changed: now } : { age: now, changed: now };
  };
}

function endsSome(lines: Iterable<string>, tail: string): boolean {
  for (const line of lines) if (line.endsWith(tail)) return true;
  return false;
}
