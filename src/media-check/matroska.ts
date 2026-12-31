/** A WebM or MKV from end to end (reading.ts): elements of the kinds listed here,
 *  each a number, words, or a frame of a track of pictures or sound. A track that
 *  packs its frames, subtitles, an attached file and any other element are not read. */
import { readAvcSettings, readFrame, readHevcSettings, type Codec } from "./frames.js";
import { isZeros, withoutEndZeros, type MediaReading } from "./reading.js";

const ids = (list: string): Set<number> => new Set(list.split(" ").map((id) => parseInt(id, 16)));
const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, CLUSTER = 0x1f43b675, TRACK = 0xae;
/** Each element that holds others, and the one it stands in. */
const HOLDS: Record<number, number> = {
  [EBML]: 0, [SEGMENT]: 0, 0x114d9b74: SEGMENT, 0x4dbb: 0x114d9b74, 0x1549a966: SEGMENT, 0x1654ae6b: SEGMENT, [TRACK]: 0x1654ae6b, 0xe0: TRACK, 0xe1: TRACK, 0x55b0: 0xe0, 0x55d0: 0x55b0,
  0x1c53bb6b: SEGMENT, 0xbb: 0x1c53bb6b, 0xb7: 0xbb, 0x1254c367: SEGMENT, 0x7373: 0x1254c367, 0x63c0: 0x7373, 0x67c8: 0x7373, [CLUSTER]: SEGMENT, 0xa0: CLUSTER,
};
export const MKV_NUMBERS = ids("4286 42f7 42f2 42f3 4287 4285 53ac 2ad7b1 4461 4489 d7 73c5 83 b9 88 55aa 9c 6de7 6df8 23e383 23314f 55ee aa 56aa 56bb b0 ba 54b0 54ba 54b2 54aa 54bb 54cc 54dd 9a 9d 53b8 53c0 55b1 55b2 55b3 55b4 55b5 55b6 55b7 55b8 55b9 55ba 55bb 55bc 55bd 55d1 55d2 55d3 55d4 55d5 55d6 55d7 55d8 55d9 55da b5 78b5 9f 6264 b3 f7 f1 b2 f0 5378 68ca 63c5 4484 e7 ab a7 9b fb 75a2");
const WORDS = ids("4282 7ba9 4d80 5741 536e 22b59c 22b59d 86 258688 45a3 447a 447b 4487");
/** Names of a few bytes: what a seek points at, the file's own number, a checksum. */
export const MKV_NAMES: Record<number, number> = { 0x53ab: 4, 0x73a4: 16, 0xbf: 4 };
const TRACK_NO = 0xd7, TRACK_KIND = 0x83, CODEC = 0x86, SETTINGS = 0x63a2, FREE = 0xec, FRAME = 0xa3, FRAME_IN_GROUP = 0xa1;
const PLAIN = new Set(["V_VP8", "V_VP9", "V_AV1", "A_OPUS", "A_AAC", "A_MPEG/L3", "A_AC3", "A_EAC3"]);
const MOST_SETTINGS = 64, MOST_CODEBOOKS = 16 * 1024;

/** What Vorbis sound opens with: three parts, a few numbers, words, and its tables. */
function readVorbisSettings(r: MediaReading, settings: Buffer): void {
  const [parts, first, second] = settings, at = 3 + first, tables = at + second;
  r.need(parts === 2 && first === 30 && second < 255 && tables < settings.length && [[3, 1], [at, 3], [tables, 5]].every(([from, kind]) => settings[from] === kind && settings.toString("latin1", from + 1, from + 7) === "vorbis"), "settings that are not read");
  r.numbers(settings.subarray(10, at), true, "settings");
  const words = settings.subarray(at + 7, tables);
  let next = 4 + words.readUInt32LE(0);
  r.text("tags", words.subarray(4, next));
  const count = words.readUInt32LE(next);
  next += 4;
  for (let i = 0; i < count; i++) { r.part(); const size = words.readUInt32LE(next); r.need(next + 4 + size <= words.length, "settings that are not read"); r.text("tags", words.subarray(next + 4, next + 4 + size)); next += 4 + size; }
  r.need(next + 1 === words.length && words[next] === 1, "settings that are not read");
  r.numbers(settings.subarray(tables + 7), settings.length - tables <= MOST_CODEBOOKS, "settings that are not read");
  r.coded(settings.subarray(tables + 7));
}

interface Track { no: number; kind: number; codec: string; settings: Buffer | null }
interface Element { id: number; from: number; end: number | null }

/** The element at `at`. `end` is null when it does not say, as a live recording's. */
function elementAt(r: MediaReading, bytes: Buffer, at: number): Element {
  const width = (byte: number | undefined): number => Math.clz32(byte ?? 0) - 23;
  const idWidth = width(bytes[at]), sizeAt = at + idWidth, sizeWidth = width(bytes[sizeAt]), from = sizeAt + sizeWidth;
  r.need(idWidth <= 4 && sizeWidth <= 8 && from <= bytes.length, "a part that is none");
  let size = bytes[sizeAt] & (0xff >> sizeWidth);
  for (let i = 1; i < sizeWidth; i++) size = size * 256 + bytes[sizeAt + i];
  const open = size >= 2 ** (7 * sizeWidth) - 1;
  r.need(open || from + size <= bytes.length, "a part past the end");
  return { id: bytes.readUIntBE(at, idWidth), from, end: open ? null : from + size };
}

function codecOf(r: MediaReading, { codec, settings, kind }: Track): Codec {
  r.need(kind === 1 || kind === 2, "a track that is not read");
  if (codec === "V_MPEG4/ISO/AVC" && settings) return readAvcSettings(r, settings);
  if (codec === "V_MPEGH/ISO/HEVC" && settings) return readHevcSettings(r, settings);
  if (codec === "A_VORBIS" && settings) { readVorbisSettings(r, settings); return { kind: "plain" }; }
  if (settings) r.numbers(settings, true, "settings");
  r.need(PLAIN.has(codec) && (settings?.length ?? 0) <= MOST_SETTINGS, "a track that is not read");
  return { kind: "plain" };
}

/** A block: its track's number, a time, a flag, and one frame. */
function readBlock(r: MediaReading, block: Buffer, codecs: ReadonlyMap<number, Codec>): void {
  const codec = codecs.get(block[0] & 0x7f);
  r.need((block[0] & 0x80) !== 0 && codec && (block[3] & 0x06) === 0 && block.length > 4, "a frame that is not read");
  readFrame(r, codec, block.subarray(4));
}

export function readMatroska(r: MediaReading, bytes: Buffer): void {
  const tracks: Track[] = [], codecs = new Map<number, Codec>(), open: Array<{ id: number; end: number }> = [];
  let frames = 0, at = 0, segments = 0;
  const leave = (): void => { if (open.pop()?.id === TRACK) { const track = tracks[tracks.length - 1]; r.need(!codecs.has(track.no), "two tracks of one number"); codecs.set(track.no, codecOf(r, track)); } };
  while (at < bytes.length) {
    r.part();
    while (open.length > 0 && at >= open[open.length - 1].end) leave();
    const { id, from, end } = elementAt(r, bytes, at);
    // A cluster that does not say its size goes on to the next of its level.
    if (open.at(-1)?.id === CLUSTER && HOLDS[id] === SEGMENT) leave();
    const inside = open.at(-1), stop = inside?.end ?? bytes.length;
    r.need((end ?? stop) <= stop, "a part past the end");
    if (id in HOLDS) {
      r.need(HOLDS[id] === (inside?.id ?? 0) && (end !== null || id === SEGMENT || id === CLUSTER), "a part out of place");
      if (id === SEGMENT) r.need(++segments === 1, "two videos");
      if (id === TRACK) tracks.push({ no: 0, kind: 0, codec: "", settings: null });
      open.push({ id, end: end ?? stop });
      at = from;
      continue;
    }
    r.need(end !== null && inside, "a part out of place");
    const data = bytes.subarray(from, end), track = inside.id === TRACK ? tracks[tracks.length - 1] : null;
    at = end;
    if (id === FRAME || id === FRAME_IN_GROUP) { readBlock(r, data, codecs); frames++; }
    else if (id === FREE) r.need(isZeros(data), "data in the free space");
    else if (id === SETTINGS && track) track.settings = data;
    else if (WORDS.has(id)) { r.text("tags", data); if (id === CODEC && track) track.codec = withoutEndZeros(data.toString("latin1")); }
    else if (MKV_NUMBERS.has(id)) {
      r.numbers(data, data.length <= 8, "a number that is none");
      if (track && id === TRACK_NO) track.no = data[data.length - 1];
      if (track && id === TRACK_KIND) track.kind = data[data.length - 1];
    } else r.numbers(data, data.length <= (MKV_NAMES[id] ?? -1), `a part that is not read: ${id.toString(16)}`);
  }
  while (open.length > 0) leave();
  r.need(segments === 1 && frames > 0 && tracks.some(({ kind }) => kind === 1), "a video without its frames");
}
