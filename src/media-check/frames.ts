/** One frame of a video, by its codec: pixels, and the places a codec has for
 *  something else, which are read as words or stop the reading (reading.ts). */
import { isZeros, type MediaReading } from "./reading.js";

/** `length`: of the number that says how long each unit of a frame is. */
export type Codec = { kind: "avc" | "hevc"; length: number } | { kind: "mpeg4" | "plain" };

const AVC_FRAMES = new Set([1, 5, 7, 8, 9]);
const isHevcFrame = (type: number): boolean => type <= 9 || (type >= 16 && type <= 21) || (type >= 32 && type <= 35);
/** Notes to the decoder that are a few numbers: timing, recovery, colour, layout. */
const SMALL_NOTES = new Set([0, 1, 6, 45, 129, 136, 137, 144, 147]);
const WORDS_NOTE = 5, MOST_IN_A_NOTE = 32;

function readNotes(r: MediaReading, unit: Buffer, from: number): void {
  // Two zeros and a three in it: the three is only there to break up a start code.
  const own = unit.subarray(from), letters = own.toString("latin1"), whole = letters.replaceAll("\0\0\x03", "\0\0"), notes = whole === letters ? own : r.spelled(whole, "latin1");
  let at = 0;
  const number = (): number => { let sum = 0; while (notes[at] === 255) { sum += 255; at++; } return sum + notes[at++]; };
  while (at < notes.length && !(notes[at] === 0x80 && isZeros(notes.subarray(at + 1)))) {
    r.part();
    const type = number(), size = number(), data = notes.subarray(at, at + size);
    r.need(data.length === size, "a note past its end");
    if (type === WORDS_NOTE) { r.numbers(data.subarray(0, 16), true, "a name", true); r.text("notes among the frames", data.subarray(16)); }
    else r.numbers(data, SMALL_NOTES.has(type) && size <= MOST_IN_A_NOTE, "a note that is not read");
    at += size;
  }
}

function readUnit(r: MediaReading, kind: "avc" | "hevc", unit: Buffer): void {
  r.need(unit.length > (kind === "avc" ? 0 : 1), "an empty unit");
  const type = kind === "avc" ? unit[0] & 31 : (unit[0] >> 1) & 63;
  if (kind === "avc" ? type === 6 : type === 39 || type === 40) return readNotes(r, unit, kind === "avc" ? 1 : 2);
  r.need(kind === "avc" ? AVC_FRAMES.has(type) : isHevcFrame(type), "a unit that is not read");
  r.coded(unit);
}

/** MPEG-4 frames: their units, and words of the program that made them. */
function readMpeg4(r: MediaReading, data: Buffer): void {
  const START = Buffer.from([0, 0, 1]);
  let at = data.indexOf(START);
  r.need(at === 0, "a frame that is none");
  while (at >= 0) {
    const next = data.indexOf(START, at + 3), unit = data.subarray(at + 4, next < 0 ? data.length : next);
    if (data[at + 3] === 0xb2) r.text("notes among the frames", unit); else r.coded(unit);
    at = next;
  }
}

export function readFrame(r: MediaReading, codec: Codec, data: Buffer): void {
  if (codec.kind === "plain") return r.coded(data);
  if (!("length" in codec)) { if (data.length > 0) readMpeg4(r, data); return; }
  let at = 0;
  while (at < data.length) {
    r.need(at + codec.length <= data.length, "a frame that does not add up");
    const size = data.readUIntBE(at, codec.length);
    at += codec.length;
    r.need(size > 0 && at + size <= data.length, "a frame that does not add up");
    readUnit(r, codec.kind, data.subarray(at, at + size));
    at += size;
  }
}

/** The settings an H.264 stream opens with (avcC), and how its units are measured. */
export function readAvcSettings(r: MediaReading, data: Buffer): Codec {
  r.need(data[0] === 1, "settings that are none");
  r.numbers(data.subarray(1, 5), true, "settings");
  let at = 5;
  for (const mask of [31, 255]) {
    const count = data[at++] & mask;
    for (let i = 0; i < count; i++) {
      const size = data.readUInt16BE(at);
      r.need(at + 2 + size <= data.length, "settings past their end");
      readUnit(r, "avc", data.subarray(at + 2, at + 2 + size));
      at += 2 + size;
    }
  }
  r.need(at === data.length || (at + 4 === data.length && data[at + 3] === 0), "settings with more in them");
  return { kind: "avc", length: (data[4] & 3) + 1 };
}

/** The same of an H.265 stream (hvcC). */
export function readHevcSettings(r: MediaReading, data: Buffer): Codec {
  r.numbers(data.subarray(0, 23), true, "settings");
  let at = 23;
  for (let lists = data[22]; lists > 0; lists--) {
    const count = data.readUInt16BE(at + 1);
    at += 3;
    for (let i = 0; i < count; i++) {
      const size = data.readUInt16BE(at);
      r.need(at + 2 + size <= data.length, "settings past their end");
      readUnit(r, "hevc", data.subarray(at + 2, at + 2 + size));
      at += 2 + size;
    }
  }
  r.need(at === data.length, "settings with more in them");
  return { kind: "hevc", length: (data[21] & 3) + 1 };
}
