/** An MP4 or MOV from end to end (reading.ts). Every byte of its frame data must be
 *  a frame one of its tracks points at, once. A track of anything but pictures and
 *  sound is not read. */
import { readFragment, readFragmentList, readPartList, readUsual, type Placed } from "./fragments.js";
import { readAvcSettings, readFrame, readHevcSettings, type Codec } from "./frames.js";
import { readColourProfile } from "./picture-notes.js";
import { allTaken, isZeros, type MediaReading } from "./reading.js";

interface Track { no: number; handler: string; codec: Codec | null; sizes: Buffer | null; places: Buffer | null; longPlaces: boolean; perPlace: Buffer | null; timing: Buffer[]; starts: Buffer | null }
type Leaf = (r: MediaReading, data: Buffer, track: Track, reach: Reach) => void;
/** Read the boxes in `data` as those of `parent`. */
type Reach = (data: Buffer, parent: string) => void;

const newTrack = (): Track => ({ no: 0, handler: "", codec: null, sizes: null, places: null, longPlaces: false, perPlace: null, timing: [], starts: null });

const nameAt = (bytes: Buffer, at: number): string => bytes.toString("latin1", at, at + 4);

/** What may stand in each box that holds boxes. */
export const MP4_PARTS: Record<string, string> = {
  moov: "mvhd trak mvex udta meta", mvex: "mehd trex", trak: "tkhd edts tref tapt mdia udta", edts: "elst", tapt: "clef prof enof", mdia: "mdhd hdlr elng minf",
  minf: "vmhd smhd hdlr dinf stbl", dinf: "dref", stbl: "stsd stts ctts stss stsc stsz stco co64 sdtp sgpd sbgp cslg",
  visual: "avcC hvcC vpcC av1C pasp colr btrt fiel clap mdcv clli dvcC dvvC SmDm CoLL", sound: "esds wave chan btrt dOps dac3 dec3 srat", wave: "frma mp4a esds",
};
/** Boxes of a few numbers, and their sizes. */
export const MP4_NUMBERS: Record<string, number[]> = {
  mvhd: [100, 112], mehd: [8, 12], mdhd: [24, 36], vmhd: [12], smhd: [8], clef: [12], prof: [12], enof: [12], cslg: [24, 44], pasp: [8], btrt: [12], fiel: [2], clap: [32],
  mdcv: [24], clli: [4], SmDm: [28], CoLL: [8], dvcC: [24], dvvC: [24], vpcC: [12], av1C: Array.from({ length: 29 }, (_, i) => 4 + i), chan: [12, 16, 24], frma: [4], mp4a: [4], srat: [8],
  dOps: [11, 19], dac3: [3], dec3: [5, 6], tref: [12, 16, 20],
};
const VISUAL: Record<string, Codec["kind"]> = { avc1: "avc", avc3: "avc", hvc1: "hevc", hev1: "hevc", vp08: "plain", vp09: "plain", av01: "plain" };
const SOUND = new Set(["mp4a", "Opus", "ac-3", "ec-3", ".mp3", "sowt", "twos", "lpcm"]);

/** A table: a head of `head` bytes that ends with how many rows of `row` follow. */
function rows(r: MediaReading, data: Buffer, row: number, head = 8): number {
  const count = data.readUInt32BE(head - 4);
  r.numbers(data, data.length === head + count * row, "a table that does not add up");
  return count;
}

const LEAVES: Record<string, Leaf> = {
  tkhd: (r: MediaReading, data: Buffer, track: Track) => { r.numbers(data, [84, 96].includes(data.length), "a track that is none"); track.no = data.readUInt32BE(data[0] === 1 ? 20 : 12); },
  hdlr: (r: MediaReading, data: Buffer, track: Track) => {
    if (nameAt(data, 4) !== "dhlr") track.handler ||= nameAt(data, 8);
    const name = data.subarray(24);
    r.numbers(data.subarray(0, 24), data.length >= 24, "a handler that is none");
    r.text("tags", name[0] === name.length - 1 ? name.subarray(1) : name);
  },
  elng: (r: MediaReading, data: Buffer) => r.text("tags", data.subarray(4)),
  elst: (r: MediaReading, data: Buffer) => r.need(rows(r, data, data[0] === 1 ? 20 : 12) <= 16, "a list of cuts that is none"),
  // One place for the frames, and it is this file.
  dref: (r: MediaReading, data: Buffer) => r.numbers(data, data.length === 20 && data.readUInt32BE(4) === 1 && ["url ", "alis"].includes(nameAt(data, 12)) && data.readUInt32BE(16) === 1, "frames that are elsewhere"),
  avcC: (r: MediaReading, data: Buffer, track: Track) => { track.codec = readAvcSettings(r, data); },
  hvcC: (r: MediaReading, data: Buffer, track: Track) => { track.codec = readHevcSettings(r, data); },
  colr: (r: MediaReading, data: Buffer) => { if (["prof", "rICC"].includes(nameAt(data, 0))) readColourProfile(r, data.subarray(4)); else r.numbers(data, [10, 11].includes(data.length), "colours that are not read"); },
  esds: (r: MediaReading, data: Buffer) => r.numbers(data, data[4] === 3 && data.length <= 64, "settings that are not read"),
  stsd: readEntry,
  stts: (r: MediaReading, data: Buffer, track: Track) => { rows(r, data, 8); track.timing.push(data); },
  ctts: (r: MediaReading, data: Buffer, track: Track) => { rows(r, data, 8); track.timing.push(data); },
  stss: (r: MediaReading, data: Buffer, track: Track) => { rows(r, data, 4); track.starts = data; },
  stsc: (r: MediaReading, data: Buffer, track: Track) => { rows(r, data, 12); track.perPlace = data; },
  stsz: (r: MediaReading, data: Buffer, track: Track) => { r.numbers(data, data.readUInt32BE(4) !== 0 ? data.length === 12 : rows(r, data, 4, 12) >= 0, "a table that does not add up"); track.sizes = data; },
  stco: (r: MediaReading, data: Buffer, track: Track) => { rows(r, data, 4); track.places = data; },
  co64: (r: MediaReading, data: Buffer, track: Track) => { rows(r, data, 8); track.places = data; track.longPlaces = true; },
  sdtp: (r: MediaReading, data: Buffer) => r.numbers(data, new Set(data.subarray(4)).size <= 6, "a table that is not read"),
  sgpd: (r: MediaReading, data: Buffer) => r.numbers(data, ["roll", "prol"].includes(nameAt(data, 4)) && data.length <= 24, "a table that is not read"),
  sbgp: (r: MediaReading, data: Buffer) => r.numbers(data, ["roll", "prol"].includes(nameAt(data, 4)) && data.length <= 28, "a table that is not read"),
};

/** The one kind of frame a track has. */
function readEntry(r: MediaReading, data: Buffer, track: Track, reach: Reach): void {
  const kind = nameAt(data, 12), entry = data.subarray(16);
  r.need(data.readUInt32BE(4) === 1 && data.readUInt32BE(8) === data.length - 8 && isZeros(entry.subarray(0, 6)), "a track that is not read");
  if (VISUAL[kind]) {
    const name = entry.subarray(42, 74);
    r.need(name[0] <= 31 && isZeros(name.subarray(1 + name[0])), "a track that is not read");
    r.text("tags", name.subarray(1, 1 + name[0]));
    r.numbers(entry.subarray(0, 42), true, "a kind of frame");
    r.numbers(entry.subarray(74, 78), true, "a kind of frame");
    if (VISUAL[kind] === "plain") track.codec = { kind: "plain" };
    return reach(entry.subarray(78), "visual");
  }
  r.need(SOUND.has(kind), "a track that is not read");
  track.codec = { kind: "plain" };
  r.numbers(entry.subarray(0, [28, 44, 64][entry.readUInt16BE(8)] ?? entry.length), true, "a kind of sound");
  reach(entry.subarray([28, 44, 64][entry.readUInt16BE(8)] ?? entry.length), "sound");
}

/** Tags: a list of names by number, or named, each with its words or a number. */
function readTags(r: MediaReading, data: Buffer): void {
  const from = nameAt(data, 4) === "hdlr" ? 0 : 4;
  r.need(isZeros(data.subarray(0, from)), "tags that are not read");
  for (const [type, part] of boxesIn(r, data.subarray(from))) {
    if (type === "hdlr") r.text("tags", part.subarray(24));
    else if (type === "keys") for (const [, name] of boxesIn(r, part.subarray(8))) r.text("tags", name);
    else if (type === "ilst") for (const [name, item] of boxesIn(r, part)) {
      r.text("tag names", name.replace(/^\0+[^\0]*$/, ""));
      for (const [half, value] of boxesIn(r, item)) {
        if (half === "mean" || half === "name") { r.text("tag names", value.subarray(4)); continue; }
        const kind = value.readUInt32BE(0), words = value.subarray(8);
        r.need(half === "data", "a tag that is not read");
        if (kind === 1) r.text("tags", words); else r.numbers(words, [0, 21, 22, 23, 24].includes(kind) && words.length <= 8, "a tag that is not read");
      }
    } else r.need(type === "free" && isZeros(part), "tags that are not read");
  }
}

/** A box of the owner's words, straight in it (\xa9 and three letters). */
function readOwnWords(r: MediaReading, data: Buffer): void {
  let at = 0;
  while (at + 4 <= data.length) {
    const size = data.readUInt16BE(at);
    r.need(at + 4 + size <= data.length, "a tag that is not read");
    r.text("tags", data.subarray(at + 4, at + 4 + size));
    at += 4 + size;
  }
  r.need(isZeros(data.subarray(at)), "a tag that is not read");
}

/** Where it was made: a name, what the place was to it, three numbers, and two more
 *  texts, each ended by a zero. */
function readPlace(r: MediaReading, data: Buffer): void {
  const name = data.indexOf(0, 6), body = name < 0 ? -1 : data.indexOf(0, name + 14), notes = body < 0 ? -1 : data.indexOf(0, body + 1);
  r.need(notes === data.length - 1, "a tag that is not read");
  r.numbers(data.subarray(name + 1, name + 14), true, "a place");
  for (const [from, to] of [[6, name], [name + 14, body], [body + 1, notes]]) r.text("tags", data.subarray(from, to));
}

function* boxesIn(r: MediaReading, bytes: Buffer): Generator<[string, Buffer, number]> {
  let at = 0;
  while (at < bytes.length) {
    r.part();
    // A list may end with zeros in place of one more.
    if (isZeros(bytes.subarray(at, at + 8)) && isZeros(bytes.subarray(at))) return;
    r.need(at + 8 <= bytes.length, "a part past the end");
    const short = bytes.readUInt32BE(at), long = short === 1, head = long ? 16 : 8;
    const size = short === 0 ? bytes.length - at : long ? Number(bytes.readBigUInt64BE(at + 8)) : short;
    r.need(size >= head && at + size <= bytes.length, "a part past the end");
    yield [nameAt(bytes, at + 4), bytes.subarray(at + head, at + size), at + head];
    at += size;
  }
}

/** Where each frame of a track lies, as its tables say. */
function placesOf(r: MediaReading, { sizes, places, longPlaces, perPlace }: Track): Array<[number, number]> {
  r.need(sizes && places && perPlace, "a track without its tables");
  const same = sizes.readUInt32BE(4), count = sizes.readUInt32BE(8), many = places.readUInt32BE(4), steps = perPlace.readUInt32BE(4), frames: Array<[number, number]> = [];
  let step = -1, each = 0, sum = 0;
  for (let place = 0; place < many; place++) {
    while (step + 1 < steps && perPlace.readUInt32BE(8 + 12 * (step + 1)) === place + 1) {
      step++;
      each = perPlace.readUInt32BE(12 + 12 * step);
      r.need(perPlace.readUInt32BE(16 + 12 * step) === 1, "a track of two kinds");
    }
    sum += each;
    let at = longPlaces ? Number(places.readBigUInt64BE(8 + 8 * place)) : places.readUInt32BE(8 + 4 * place);
    if (same === 0) for (let i = 0; i < each; i++) {
      r.part();
      r.need(frames.length < count, "a table that does not add up");
      const size = sizes.readUInt32BE(12 + 4 * frames.length);
      frames.push([at, at + size]);
      at += size;
    } else { r.part(); frames.push([at, at + each * same]); }
  }
  r.need(step === steps - 1 && sum === count, "a table that does not add up");
  return frames;
}

function readFrames(r: MediaReading, bytes: Buffer, tracks: readonly Track[], data: ReadonlyArray<[number, number]>, placed: readonly Placed[]): void {
  const all: Array<[number, number, Codec]> = [], codecs = new Map<number, Codec>();
  for (const track of tracks) {
    const frames = placesOf(r, track), count = track.sizes!.readUInt32BE(8);
    r.need(track.codec && ["vide", "soun"].includes(track.handler), "a track that is not read");
    for (const timing of track.timing) {
      let sum = 0;
      for (let at = 8; at < timing.length; at += 8) sum += timing.readUInt32BE(at);
      r.need(sum === count, "a table that does not add up");
    }
    for (let at = 8, last = 0; track.starts && at < track.starts.length; at += 4) { const no = track.starts.readUInt32BE(at); r.need(no > last && no <= count, "a table that does not add up"); last = no; }
    for (const [from, to] of frames) all.push([from, to, track.codec]);
    r.need(!codecs.has(track.no), "two tracks of one number");
    codecs.set(track.no, track.codec);
  }
  for (const { track, from, to } of placed) { const codec = codecs.get(track); r.need(codec, "frames of no track"); all.push([from, to, codec]); }
  const taken = all.filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0]);
  // Each byte is told once: a frame listed again and again would be read as often.
  for (const [i, [from, to]] of taken.entries()) r.need(from >= (i > 0 ? taken[i - 1][1] : 0) && to <= bytes.length, "a frame in the place of another");
  for (const [from, to, codec] of taken) readFrame(r, codec, bytes.subarray(from, to));
  let next = 0;
  for (const [from, to] of [...data].sort((a, b) => a[0] - b[0])) {
    const own: Array<[number, number]> = [];
    for (; next < taken.length && taken[next][0] < to; next++) { r.need(taken[next][0] >= from && taken[next][1] <= to, "a frame outside the frames"); own.push([taken[next][0] - from, taken[next][1] - from]); }
    r.need(allTaken(bytes.subarray(from, to), own), "data among the frames");
  }
  r.need(next === taken.length && tracks.some(({ handler }) => handler === "vide") && taken.length > 0, "a video without its frames");
}

export function readMp4(r: MediaReading, bytes: Buffer): void {
  const tracks: Track[] = [], frames: Array<[number, number]> = [], usual = new Map<number, number>(), starts = new Set<number>(), fragments: Array<[number, Buffer]> = [];
  const reach = (data: Buffer, parent: string, track: Track): void => r.later(() => {
    const allowed = MP4_PARTS[parent].split(" "), once = new Set<string>();
    for (const [type, part] of boxesIn(r, data)) {
      // An old list in a sound track ends with an empty box of no name.
      if (["free", "skip", "wide", "\0\0\0\0"].includes(type)) { r.need(isZeros(part), "data in the free space"); continue; }
      r.need(allowed.includes(type) && (type === "trak" || type === "trex" || !once.has(type)), `a part that is not read: ${JSON.stringify(type)}`);
      once.add(type);
      readBox(type, part, track);
    }
  });
  const readBox = (type: string, part: Buffer, track: Track): void => {
    if (type === "trak") { track = newTrack(); tracks.push(track); }
    if (type === "meta") readTags(r, part);
    else if (type === "trex") readUsual(r, part, usual);
    else if (type === "udta") for (const [name, value] of boxesIn(r, part)) {
      if (name === "meta") readTags(r, value);
      else if (name === "loci") readPlace(r, value);
      else { r.need(name.startsWith("\xa9"), "a tag that is not read"); readOwnWords(r, value); }
    } else if (MP4_NUMBERS[type]) r.numbers(part, MP4_NUMBERS[type].includes(part.length), `a part that is not read: ${type}`);
    else if (LEAVES[type]) LEAVES[type](r, part, track, (data, parent) => reach(data, parent, track));
    else reach(part, type, track);
  };
  let movies = 0;
  for (const [type, part, at] of boxesIn(r, bytes)) {
    if (type === "ftyp") { r.need(part.length % 4 === 0 && part.length <= 128, "a kind that is none"); r.text("tags", r.joined([part.subarray(0, 4), part.subarray(8)]).toString("latin1").replaceAll("\0", " ")); r.numbers(part.subarray(4, 8), true, "a number"); }
    else if (type === "moov") { r.need(++movies === 1, "two movies"); reach(part, "moov", newTrack()); }
    else if (type === "mdat") frames.push([at, at + part.length]);
    else if (type === "moof") { starts.add(at - 8); fragments.push([at - 8, part]); }
    else if (type === "sidx") readPartList(r, part, bytes.length - at - part.length);
    else if (type === "mfra") r.last(() => readFragmentList(r, boxesIn(r, part), part.length + 8, starts));
    else r.need(["free", "skip", "wide"].includes(type) && isZeros(part), "a part that is not read");
  }
  r.need(movies === 1, "a video without a description");
  // Last, when the whole description has been read.
  r.last(() => readFrames(r, bytes, tracks, frames, fragments.flatMap(([start, part]) => readFragment(r, start, (data) => boxesIn(r, data), part, usual))));
}
