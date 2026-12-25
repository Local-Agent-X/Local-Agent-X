/**
 * How old a re-indexed chunk is. A changed file gets new chunk rows, and a new
 * row stamped "now" made recall present a 90-day-old fact as "just now". Every
 * index write takes its clocks from here.
 *
 * `age` (chunks.updated_at) is what recall shows: the clock of the oldest line
 * the chunk RETAINS from the file as it was, and now when it retains none. A
 * content line is retained when
 *   1. it stood under the same heading path before; or
 *   2. it stood elsewhere in the file and is distinctive: not short, and under
 *      one heading only; or
 *   3. it left the heading it stood under, as did more than half of the chunk
 *      (a section renamed or moved); or
 *   4. the file gained no line at all, so everything in it only moved (a new
 *      cut, a reorder, a removal).
 * Filler, a short line that stood in several places ("  Status: ok"), counts
 * only for a chunk that holds nothing else and gained nothing.
 * Blank lines, headings, rules and the page's own rebuilt-on line are not
 * content. So a fact added to a section, pushed out of it or edited leaves its
 * neighbours their age; the new fact reads as old as they do, for one chunk has
 * one clock, and a caution shown too early beats an old fact shown as fresh.
 *
 * `changed` (chunks.changed_at) is when the chunk last gained a content line,
 * for readers that want what is new (extract.ts): now when it holds a line the
 * file did not, else the newest arrival among its lines.
 *
 * The old text is read once, into a map of its lines. An index from before
 * 2026-12 can hold hundreds of ever-longer copies of one section, so a copy is
 * read only past the end of the one before it, and nothing here grows with the
 * number of chunks a line is in.
 */
import type { Chunk } from "./types.js";
import { headingRows, isWindowCut, longLineParts } from "./chunk-documents.js";
import { isPageMaintenanceLine } from "./entity-page-lines.js";

export interface PriorChunk {
  hash: string | null;
  text: string;
  startLine: number;
  endLine: number;
  age: number;
  changed: number;
}

export interface ChunkClock { age: number; changed: number }

/** A line this short that stands in several places labels things ("- Status:
 *  done", "Agent: noted"); one that says something about something is longer. */
const FILLER_CHARS = 30;

/** The clock of each chunk of `next`. `prior` is every chunk the path had, in
 *  file order; `next` every chunk it will have. */
export function chunkClocks(prior: Iterable<PriorChunk>, next: readonly Chunk[], source: string, now: number): (chunk: Chunk) => ChunkClock {
  // A repeated line means something in a document and nothing in a chat, where
  // "[user] continue" opens many exchanges: there only whole text counts.
  if (source === "session" || source === "import") return exchangeClock([...prior], now);
  return documentClock(prior, next, source, now);
}

function older(a: ChunkClock | undefined, b: ChunkClock): ChunkClock {
  return a ? { age: Math.min(a.age, b.age), changed: Math.min(a.changed, b.changed) } : { age: b.age, changed: b.changed };
}

/** Rows with one text: the oldest age, and the last time any of them changed. */
function sameText(a: ChunkClock | undefined, b: ChunkClock): ChunkClock {
  return a ? { age: Math.min(a.age, b.age), changed: Math.max(a.changed, b.changed) } : { age: b.age, changed: b.changed };
}

function exchangeClock(prior: readonly PriorChunk[], now: number): (chunk: Chunk) => ChunkClock {
  const byHash = new Map<string, ChunkClock>();
  for (const p of prior) if (p.hash) byHash.set(p.hash, sameText(byHash.get(p.hash), p));
  const texts = prior.map((p) => ({ age: p.age, text: p.text.trim() })).filter(({ text }) => text);
  return (chunk) => {
    const same = byHash.get(chunk.hash);
    if (same) return same;
    let age = now;
    for (const p of texts) if (p.age < age && chunk.text.includes(p.text)) age = p.age;
    return { age, changed: now };
  };
}

/** One content line of the old file: its clock, and where it stood. */
interface OldLine extends ChunkClock { places: Set<number>; paths: Set<string> }

interface OldFile {
  byHash: Map<string, ChunkClock>;
  lines: Map<string, OldLine>;
  underPath: Map<string, Map<string, { clock: ChunkClock; places: Set<number> }>>;
  /** Headings and rules, for a chunk that holds nothing else. */
  bare: Map<string, ChunkClock>;
}

/** The headings above a line, outermost first. */
class HeadingPath {
  private stack: Array<{ level: number; text: string }> = [];
  key = "";
  enter(heading: string): void {
    const level = /^#+/.exec(heading)![0].length;
    this.stack = this.stack.filter((h) => h.level < level);
    this.stack.push({ level, text: heading.replace(/\s+/g, " ") });
    this.key = this.stack.map((h) => h.text).join("\n");
  }
}

const isContent = (line: string) => /[\p{L}\p{N}]/u.test(line) && !isPageMaintenanceLine(line);

/** A chunk of the old file with its whole text or, for a copy that goes on from
 *  the chunk before it, only the part that chunk did not hold. */
interface Stretch { rows: string[]; firstLine: number; clock: ChunkClock }

/** String.startsWith goes character by character; comparing the slice does not,
 *  and is over ten times faster on copies this long. */
const startsWith = (text: string, start: string) => text.length >= start.length && text.slice(0, start.length) === start;

/** Old chunks in runs: each chunk of a run starts with the whole text of the
 *  one before it. Any other chunk is a run of one. */
function* runsOf(prior: Iterable<PriorChunk>, byHash: OldFile["byHash"]): Generator<{ stretches: Stretch[]; endLine: number }> {
  let run: Stretch[] = [];
  let last: PriorChunk | null = null;
  for (const p of prior) {
    if (p.hash) byHash.set(p.hash, sameText(byHash.get(p.hash), p));
    const goesOn = last !== null && p.startLine === last.startLine && startsWith(p.text, last.text);
    if (!goesOn && last) { yield { stretches: run, endLine: last.endLine }; run = []; }
    // From the start of the line the shorter copy ended on, in case it grew.
    const from = goesOn ? last!.text.lastIndexOf("\n") + 1 : 0;
    const before: number = goesOn ? run[run.length - 1].firstLine + run[run.length - 1].rows.length - 1 : p.startLine;
    run.push({ rows: p.text.slice(from).split("\n"), firstLine: before, clock: { age: p.age, changed: p.changed } });
    last = p;
  }
  if (last) yield { stretches: run, endLine: last.endLine };
}

function readOldFile(prior: Iterable<PriorChunk>): OldFile {
  const old: OldFile = { byHash: new Map(), lines: new Map(), underPath: new Map(), bare: new Map() };
  const path = new HeadingPath();
  let readTo = 0;
  for (const { stretches, endLine } of runsOf(prior, old.byHash)) {
    // A line is in its own copy and every longer one: it is as old as the oldest.
    let clock: ChunkClock | undefined;
    for (let i = stretches.length - 1; i >= 0; i--) stretches[i].clock = clock = older(clock, stretches[i].clock);
    for (const s of stretches) addStretch(old, path, s, readTo);
    readTo = Math.max(readTo, endLine);
  }
  return old;
}

function addStretch(old: OldFile, path: HeadingPath, { rows, firstLine, clock }: Stretch, readTo: number): void {
  const headings = headingRows(rows);
  rows.forEach((row, i) => {
    const line = row.trim();
    if (!line) return;
    const at = firstLine + i;
    // The overlap of two windows was read, under its own headings, already.
    const again = at <= readTo;
    if (headings[i] || !isContent(line)) {
      if (headings[i] && !again) path.enter(line);
      old.bare.set(line, older(old.bare.get(line), clock));
      return;
    }
    for (const part of longLineParts(line)) {
      const seen = old.lines.get(part);
      const paths = again && seen ? [...seen.paths] : [path.key];
      old.lines.set(part, {
        ...older(seen, clock),
        places: (seen?.places ?? new Set()).add(at),
        paths: paths.reduce((all, p) => all.add(p), seen?.paths ?? new Set<string>()),
      });
      for (const p of paths) addUnder(old, p, part, at, clock);
    }
  });
}

function addUnder(old: OldFile, path: string, line: string, at: number, clock: ChunkClock): void {
  let under = old.underPath.get(path);
  if (!under) old.underPath.set(path, under = new Map());
  const seen = under.get(line);
  under.set(line, { clock: older(seen?.clock, clock), places: (seen?.places ?? new Set()).add(at) });
}

interface NewChunkLines { content: Array<{ line: string; path: string }>; bare: string[] }

/** The lines of each new chunk, and which of them stand under which path. */
function readNewFile(next: readonly Chunk[], source: string): { ofChunk: Map<Chunk, NewChunkLines>; places: Map<string, Set<string>>; standing: Set<string> } {
  const ofChunk = new Map<Chunk, NewChunkLines>();
  const places = new Map<string, Set<string>>();
  const standing = new Set<string>();
  const path = new HeadingPath();
  next.forEach((chunk, n) => {
    const held: NewChunkLines = { content: [], bare: [] };
    const rows = chunk.text.split("\n");
    const headings = headingRows(rows);
    rows.forEach((row, i) => {
      const line = row.trim();
      if (!line) return;
      if (headings[i] || !isContent(line)) {
        if (headings[i]) path.enter(line);
        held.bare.push(line);
        return;
      }
      // A window opens mid-line; the whole line ended the window before it.
      if (i === 0 && n > 0 && rows.length > 1 && isWindowCut(source)) return;
      for (const part of longLineParts(line)) {
        held.content.push({ line: part, path: path.key });
        standing.add(`${path.key}\0${part}`);
        places.set(part, (places.get(part) ?? new Set()).add(String(chunk.startLine + i)));
      }
    });
    ofChunk.set(chunk, held);
  });
  return { ofChunk, places, standing };
}

function documentClock(prior: Iterable<PriorChunk>, next: readonly Chunk[], source: string, now: number): (chunk: Chunk) => ChunkClock {
  const old = readOldFile(prior);
  const { ofChunk, places, standing } = readNewFile(next, source);
  let onlyMoved = true;
  for (const [line, at] of places) if (at.size > (old.lines.get(line)?.places.size ?? 0)) { onlyMoved = false; break; }
  const leftItsHeading = (seen: OldLine, line: string) => {
    for (const p of seen.paths) if (standing.has(`${p}\0${line}`)) return false;
    return true;
  };

  return (chunk) => {
    const same = old.byHash.get(chunk.hash);
    if (same) return same;
    const { content, bare } = ofChunk.get(chunk)!;
    if (content.length === 0) return clockOfBare(old, bare, now);

    const seen = content.map(({ line, path }) => {
      const own = old.underPath.get(path)?.get(line);
      const any = old.lines.get(line);
      return { line, own, any, left: !own && !!any && leftItsHeading(any, line) };
    });
    const mostlyMoved = seen.filter((l) => l.left).length * 2 > seen.length;
    let retained: ChunkClock | undefined;
    let filler: ChunkClock | undefined;
    let arrived = 0;
    let gained = false;
    for (const { line, own, any, left } of seen) {
      const short = line.length < FILLER_CHARS;
      const clock = own?.clock ?? any;
      const stays = !!own || onlyMoved || (left && mostlyMoved) || (!!any && !short && any.paths.size === 1);
      if (!clock || !stays) { gained = true; continue; }
      if (short && (own ?? any)!.places.size > 1) filler = older(filler, clock);
      else retained = older(retained, clock);
      arrived = Math.max(arrived, clock.changed);
    }
    // Nothing but filler, and none of it new: as old as the filler.
    const age = (retained ?? (gained ? undefined : filler))?.age ?? now;
    return { age, changed: gained ? now : arrived };
  };
}

function clockOfBare(old: OldFile, bare: readonly string[], now: number): ChunkClock {
  let clock: ChunkClock | undefined;
  for (const line of bare) {
    const seen = old.bare.get(line);
    if (seen) clock = older(clock, seen);
  }
  return clock ?? { age: now, changed: now };
}
