/** An AVI from end to end (reading.ts), of one part and with MPEG-4 pictures. */
import { readFrame, type Codec } from "./frames.js";
import { isZeros, type MediaReading } from "./reading.js";

const nameAt = (bytes: Buffer, at: number): string => bytes.toString("latin1", at, at + 4);
const MPEG4 = new Set(["FMP4", "XVID", "DIVX", "DX50", "MP4V", "MP42"]);
/** MP3, sound as it is, AC-3: and how much each says beside the usual head. */
const SOUND: Record<number, number[]> = { 0x55: [30], 1: [16, 18], 0x2000: [18] };

function* chunksIn(r: MediaReading, bytes: Buffer): Generator<[string, Buffer, number]> {
  let at = 0;
  while (at < bytes.length) {
    r.part();
    r.need(at + 8 <= bytes.length, "a part past the end");
    const size = bytes.readUInt32LE(at + 4), end = at + 8 + size, list = nameAt(bytes, at) === "LIST" && size >= 4;
    r.need(end <= bytes.length && isZeros(bytes.subarray(end, end + (size % 2))), "a part past the end");
    yield [list ? `LIST ${nameAt(bytes, at + 8)}` : nameAt(bytes, at), bytes.subarray(at + (list ? 12 : 8), end), at];
    at = end + (size % 2);
  }
}

/** Room left for an index: zeros, after the few numbers its program begins it with. */
function isRoom(data: Buffer): boolean {
  if (isZeros(data)) return true;
  const index = data.length > 24 && data.readUInt32LE(0) === 4 && data.readUInt32LE(4) === 0 && /^\d\d(?:dc|db|wb)$/.test(nameAt(data, 8)) && isZeros(data.subarray(12));
  return index || (data.toString("latin1", 0, 8) === "odmldmlh" && data.readUInt32LE(8) === data.length - 12 && isZeros(data.subarray(12)));
}

function readStream(r: MediaReading, list: Buffer): Codec & { picture: boolean } {
  let picture = false, known = false;
  for (const [type, data] of chunksIn(r, list)) {
    if (type === "strh") { picture = nameAt(data, 0) === "vids"; r.numbers(data, (picture || nameAt(data, 0) === "auds") && data.length === 56, "a track that is not read"); }
    else if (type === "strf") {
      known = true;
      r.numbers(data, picture ? data.length === 40 && data.readUInt32LE(0) === 40 && MPEG4.has(nameAt(data, 16).toUpperCase()) : SOUND[data.readUInt16LE(0)]?.includes(data.length), "a track that is not read");
    } else if (type === "strn") r.text("tags", data);
    else r.numbers(data, type === "vprp" ? data.length === 68 : type === "JUNK" && isRoom(data), "a part that is not read");
  }
  r.need(known, "a track that is not read");
  return { kind: picture ? "mpeg4" : "plain", picture };
}

export function readAvi(r: MediaReading, bytes: Buffer): void {
  const streams: Array<Codec & { picture: boolean }> = [], frames: Array<{ name: string; size: number }> = [];
  const stop = 8 + bytes.readUInt32LE(4);
  let pictures = 0;
  r.need(stop <= bytes.length && isZeros(bytes.subarray(stop)), "data after the video");
  for (const [type, data] of chunksIn(r, bytes.subarray(12, stop))) {
    if (type === "LIST hdrl") for (const [part, own] of chunksIn(r, data)) {
      if (part === "LIST strl") streams.push(readStream(r, own));
      else r.numbers(own, part === "avih" ? own.length === 56 : part === "JUNK" && isRoom(own), "a part that is not read");
    } else if (type === "LIST INFO") for (const [name, words] of chunksIn(r, data)) { r.text("tag names", name); r.text("tags", words); }
    else if (type === "LIST movi") for (const [name, frame] of chunksIn(r, data)) {
      const stream = /^\d\d(?:dc|db|wb)$/.test(name) ? streams[Number(name.slice(0, 2))] : undefined;
      r.need(stream && stream.picture !== name.endsWith("wb"), "a part that is not read");
      readFrame(r, stream, frame);
      if (stream.picture && frame.length > 0) pictures++;
      frames.push({ name, size: frame.length });
    } else if (type === "idx1") {
      r.need(data.length === 16 * frames.length, "a list of frames that does not add up");
      for (const [i, { name, size }] of frames.entries()) r.need(nameAt(data, 16 * i) === name && data.readUInt32LE(16 * i + 12) === size, "a list of frames that does not add up");
    } else r.need(type === "JUNK" && isRoom(data), "a part that is not read");
  }
  r.need(pictures > 0, "a video without its frames");
}
