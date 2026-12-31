// How a part is put in a real file of each format (real-media.test-helper.ts), by the
// format's own rules, so a test says only what the part holds.
import { crc32 } from "node:zlib";
import { REAL_MEDIA } from "../tools/shared/real-media.test-helper.js";
import { readMedia, type MediaRead } from "./index.js";

/** A reading that looks for nothing in what it unpacks. */
export const readUnsearched = (bytes: Buffer, until?: number): Promise<MediaRead> => readMedia(bytes, { take: () => null, next: () => {}, end: () => null }, until);

export const u32 = (value: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
export const l32 = (value: number): Buffer => Buffer.from(u32(value)).swap32();
export const u16 = (value: number): Buffer => u32(value).subarray(2);
export const pngPart = (type: string, data: Buffer): Buffer => { const body = Buffer.concat([Buffer.from(type), data]); return Buffer.concat([u32(data.length), body, u32(crc32(body))]); };
/** After the header, before what is there. */
export const inPng = (type: string, data: Buffer, png = REAL_MEDIA.png): Buffer => Buffer.concat([png.subarray(0, 33), pngPart(type, data), png.subarray(33)]);
export const inJpeg = (marker: number, data: Buffer, jpeg = REAL_MEDIA.jpg): Buffer => Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, marker]), u16(data.length + 2), data, jpeg.subarray(2)]);
/** A colour profile that holds one tag. */
export const iccOf = (tag: Buffer): Buffer => {
  const icc = Buffer.concat([Buffer.alloc(36), Buffer.from("acsp"), Buffer.alloc(88), u32(1), Buffer.from("test"), u32(144), u32(tag.length), tag]);
  u32(icc.length).copy(icc);
  return icc;
};
/** What the box of a signed record says of itself. */
export const recordLabel = (kind: string, name: string): Buffer => Buffer.concat([Buffer.alloc(8), Buffer.from(kind), Buffer.from("00110010800000aa00389b71", "hex"), Buffer.from([3]), Buffer.from(`${name}\0`)]).fill(u32(8 + 16 + 1 + name.length + 1), 0, 4).fill("jumd", 4, 8);
/** Before the frames, in pieces of `piece` bytes. */
export const inGif = (words: Buffer, piece: number, gif = REAL_MEDIA.gif): Buffer => {
  const pieces: Buffer[] = [], at = 13 + (gif[10] & 0x80 ? 3 * 2 ** ((gif[10] & 7) + 1) : 0);
  for (let from = 0; from < words.length; from += piece) { const part = words.subarray(from, from + piece); pieces.push(Buffer.from([part.length]), part); }
  return Buffer.concat([gif.subarray(0, at), Buffer.from([0x21, 0xfe]), ...pieces, Buffer.from([0]), gif.subarray(at)]);
};
export const riffPart = (type: string, data: Buffer): Buffer => Buffer.concat([Buffer.from(type), l32(data.length), data, Buffer.alloc(data.length % 2)]);
export const sized = (riff: Buffer): Buffer => { l32(riff.length - 8).copy(riff, 4); return riff; };
export const inWebp = (type: string, data: Buffer): Buffer => sized(Buffer.concat([REAL_MEDIA.webp, riffPart(type, data)]));
/** A list of its own at the end. */
export const inAvi = (list: string, data: Buffer): Buffer => sized(Buffer.concat([REAL_MEDIA.avi, riffPart("LIST", Buffer.concat([Buffer.from(list), data]))]));
export const box = (type: string, data: Buffer): Buffer => Buffer.concat([u32(data.length + 8), Buffer.from(type, "latin1"), data]);
export const inMp4 = (type: string, data: Buffer): Buffer => Buffer.concat([REAL_MEDIA.mp4, box(type, data)]);
/** In the movie's own description, in place of the tags there; it is the last box. */
export const inMovie = (type: string, data: Buffer, mp4 = REAL_MEDIA.mp4): Buffer => {
  const moov = mp4.indexOf("moov") - 4, udta = mp4.lastIndexOf("udta") - 4, out = Buffer.concat([mp4.subarray(0, udta), box(type, data)]);
  u32(out.length - moov).copy(out, moov);
  return out;
};
/** At the end of the segment, whose size is written anew. */
export const inMatroska = (id: string, data: Buffer): Buffer => {
  const mkv = REAL_MEDIA.mkv, at = mkv.indexOf("18538067", 0, "hex") + 4;
  const body = Buffer.concat([mkv.subarray(at + 8), Buffer.from(id, "hex"), Buffer.from([0x40 | (data.length >> 8), data.length & 0xff]), data]);
  return Buffer.concat([mkv.subarray(0, at), Buffer.from([0x01, 0, 0, 0]), u32(body.length), body]);
};
