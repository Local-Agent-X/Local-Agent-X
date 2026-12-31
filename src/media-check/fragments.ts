/** The fragments of an MP4 (moof), as browsers and streams record it: where the
 *  frames of each lie, for mp4.ts, and the lists of fragments, which say nothing of
 *  their own. */
import type { MediaReading } from "./reading.js";

export type MovieBox = [type: string, data: Buffer, at: number];
/** Frames of the track of that number, from and to in the file. */
export interface Placed { track: number; from: number; to: number }
/** What a frame of a track weighs when its fragment does not say. */
export type UsualSizes = ReadonlyMap<number, number>;

export function readUsual(r: MediaReading, trex: Buffer, usual: Map<number, number>): void {
  r.numbers(trex, trex.length === 24 && !usual.has(trex.readUInt32BE(4)), "a fragment that is none");
  usual.set(trex.readUInt32BE(4), trex.readUInt32BE(16));
}

/** The head of one track's part: its number, where it counts from, its usual size. */
function headOf(r: MediaReading, tfhd: Buffer, start: number, usual: UsualSizes): { track: number; base: number; size: number } {
  const flags = tfhd.readUInt32BE(0) & 0xffffff, track = tfhd.readUInt32BE(4);
  r.numbers(tfhd, true, "a fragment");
  let at = 8, base = start, size = usual.get(track);
  r.need((flags & ~0x03003b) === 0 && size !== undefined, "a fragment that is none");
  if (flags & 1) { base = Number(tfhd.readBigUInt64BE(at)); at += 8; }
  if (flags & 2) { r.need(tfhd.readUInt32BE(at) === 1, "a track of two kinds"); at += 4; }
  if (flags & 8) at += 4;
  if (flags & 0x10) { size = tfhd.readUInt32BE(at); at += 4; }
  if (flags & 0x20) at += 4;
  r.need(at === tfhd.length, "a fragment that is none");
  return { track, base, size };
}

/** `start`: where this fragment stands in the file. */
export function readFragment(r: MediaReading, start: number, boxes: (data: Buffer) => Iterable<MovieBox>, moof: Buffer, usual: UsualSizes): Placed[] {
  const placed: Placed[] = [], once = new Set<number>();
  let heads = 0;
  for (const [part, data] of boxes(moof)) {
    if (part === "mfhd") { r.numbers(data, data.length === 8 && ++heads === 1, "a fragment that is none"); continue; }
    r.need(part === "traf", "a fragment with a part that is not read");
    let head: ReturnType<typeof headOf> | null = null, next = 0;
    for (const [type, own] of boxes(data)) {
      if (type === "tfhd") { r.need(!head, "a fragment that is none"); head = headOf(r, own, start, usual); r.need(!once.has(head.track), "a fragment that is none"); once.add(head.track); next = head.base; continue; }
      r.need(head, "a fragment that is none");
      if (type === "tfdt") { r.numbers(own, [8, 12].includes(own.length), "a fragment that is none"); continue; }
      r.need(type === "trun", "a fragment with a part that is not read");
      next = readRun(r, own, { ...head, next }, placed);
    }
  }
  r.need(heads === 1 && once.size > 0, "a fragment that is none");
  return placed;
}

/** A row of frames, one after the other; past the last. */
function readRun(r: MediaReading, run: Buffer, { track, base, size, next }: { track: number; base: number; size: number; next: number }, placed: Placed[]): number {
  const flags = run.readUInt32BE(0) & 0xffffff, count = run.readUInt32BE(4), own = [0x100, 0x200, 0x400, 0x800].filter((flag) => flags & flag).length;
  r.numbers(run, true, "a fragment");
  let at = 8, from = next;
  r.need((flags & ~0xf05) === 0, "a fragment that is none");
  if (flags & 1) { from = base + run.readInt32BE(at); at += 4; }
  if (flags & 4) at += 4;
  r.need(run.length === at + 4 * own * count, "a fragment that is none");
  for (let i = 0; i < count; i++, at += 4 * own) {
    r.part();
    const to = from + (flags & 0x200 ? run.readUInt32BE(at + (flags & 0x100 ? 4 : 0)) : size);
    placed.push({ track, from, to });
    from = to;
  }
  return from;
}

/** A list of the parts of this file: as long as they are, and of no other file's. */
export function readPartList(r: MediaReading, sidx: Buffer, left: number): void {
  const at = sidx[0] === 0 ? 20 : 28, count = sidx.readUInt16BE(at + 2);
  let sum = sidx[0] === 0 ? sidx.readUInt32BE(16) : Number(sidx.readBigUInt64BE(20));
  r.numbers(sidx, sidx[0] <= 1 && sidx.length === at + 4 + 12 * count, "a list of parts that is none");
  for (let i = 0; i < count; i++) { r.part(); const size = sidx.readUInt32BE(at + 4 + 12 * i); r.need(size > 0 && size < 2 ** 31, "a list of parts that is none"); sum += size; }
  r.need(sum <= left, "a list of parts that is none");
}

/** The list at the end that says where each fragment starts, and how long it is. */
export function readFragmentList(r: MediaReading, boxes: Iterable<MovieBox>, size: number, starts: ReadonlySet<number>): void {
  for (const [type, data] of boxes) {
    if (type === "mfro") { r.need(data.length === 8 && data.readUInt32BE(4) === size, "a list of fragments that is none"); continue; }
    r.numbers(data, type === "tfra" && data.length >= 16, "a list of fragments that is none");
    const long = data[0] === 1, widths = data.readUInt32BE(8), row = (long ? 16 : 8) + 3 + (widths >> 4 & 3) + (widths >> 2 & 3) + (widths & 3), count = data.readUInt32BE(12);
    r.need(widths < 64 && data.length === 16 + row * count, "a list of fragments that is none");
    for (let i = 0; i < count; i++) { r.part(); const at = 16 + row * i; r.need(starts.has(long ? Number(data.readBigUInt64BE(at + 8)) : data.readUInt32BE(at + 4)), "a list of fragments that is none"); }
  }
}
