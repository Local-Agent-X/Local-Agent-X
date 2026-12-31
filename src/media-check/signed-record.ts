/** The signed record of who made a picture (C2PA), which picture generators and some
 *  cameras put in: boxes (JUMBF) that hold CBOR, JSON or a small picture. Its texts
 *  are words, those inside its certificates too. All else it says, its hashes, keys
 *  and signatures, numbers of any kind and marks, is bytes no one can read: they may
 *  hold no writing, and every one of them counts towards a few. A box's kind is one
 *  of those there are. */
import { readJpeg } from "./jpeg.js";
import { isZeros, wideText, type MediaReading } from "./reading.js";

/** More than two chains of certificates with their time stamps come to. */
const MOST_UNREAD = 48 * 1024;
const MOST_DEEP = 32;

/** What a box may be: four letters and the same twelve bytes, or a file put in. */
const KINDS = new Set([...["c2pa", "c2ma", "c2um", "c2cm", "c2as", "c2cl", "c2cs", "c2vc", "c2db", "cbor", "json", "uuid"].map((name) => `${Buffer.from(name).toString("hex")}00110010800000aa00389b71`), "40cb0c32bb8a489da70b2ad6f47f4369"]);

/** The bytes in one record that are neither words nor structure. */
class Unread {
  private bytes = 0;
  constructor(readonly r: MediaReading) {}
  take(data: Buffer): void {
    const r: MediaReading = this.r;
    if (isZeros(data)) return r.part();
    this.count(data.length);
    r.numbers(data, true, "bytes no one can read");
    r.coded(data);
  }
  /** So many more, which stand where they are. */
  count(more: number): void {
    const r: MediaReading = this.r;
    this.bytes += more;
    r.need(this.bytes <= MOST_UNREAD, "a signed record with more in it");
  }
}

const TEXT_TYPES = new Set([12, 18, 19, 20, 22, 23, 24, 26, 27]);
const isWriting = (data: Buffer): boolean => data.length > 0 && data.every((byte) => byte >= 0x20 && byte < 0x7f);

/** One value of a certificate (DER) and where it ends; null when there is none. */
function derAt(data: Buffer, at: number): { tag: number; from: number; to: number } | null {
  if (at + 2 > data.length || (data[at] & 31) === 31) return null;
  const long = data[at + 1] & 0x80 ? data[at + 1] & 0x7f : 0, from = at + 2 + long;
  if (long > 4 || from > data.length || data[at + 1] === 0x80) return null;
  const size = long ? data.readUIntBE(at + 2, long) : data[at + 1];
  return from + size <= data.length ? { tag: data[at], from, to: from + size } : null;
}

/** Do these bytes divide into such values from end to end? */
function isDer(r: MediaReading, data: Buffer): boolean {
  let at = 0;
  for (; at < data.length;) { r.part(); const one = derAt(data, at); if (!one) return false; at = one.to; }
  return data.length > 0;
}

function readDer(unread: Unread, data: Buffer, deep = 0): void {
  const r: MediaReading = unread.r;
  r.need(deep < MOST_DEEP, "a certificate that is none");
  for (let at = 0; at < data.length;) {
    r.part();
    const one = derAt(data, at);
    r.need(one, "a certificate that is none");
    const value = data.subarray(one.from, one.to), kind = one.tag & 31, plain = (one.tag & 0xc0) === 0;
    at = one.to;
    unread.count(1);
    if (one.tag & 0x20) readDer(unread, value, deep + 1);
    else if (plain && TEXT_TYPES.has(kind)) r.text("signed record", value);
    else if (plain && kind === 30) r.text("signed record", wideText(value, true));
    // Bytes that hold another value, as an extension of a certificate does.
    else if (plain && kind === 4 && isDer(r, value)) readDer(unread, value, deep + 1);
    else if (!plain && isWriting(value)) r.text("signed record", value);
    else unread.take(value);
  }
}

/** A value of bytes: a certificate or what holds some, or bytes no one can read. */
function readBytes(unread: Unread, data: Buffer): void {
  if (data.length > 16 && data[0] === 0x30 && isDer(unread.r, data)) readDer(unread, data); else unread.take(data);
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function readString(unread: Unread, data: Buffer): void {
  // An answer about a certificate comes in letters.
  const text = data.toString("latin1");
  if (data.length > 64 && data.length % 4 === 0 && BASE64.test(text)) {
    const bytes = unread.r.spelled(text, "base64");
    if (bytes.toString("base64") === text && bytes[0] === 0x30 && isDer(unread.r, bytes)) return readDer(unread, bytes);
  }
  unread.r.text("signed record", data);
}

/** One CBOR value at `at`; past its end. */
function readCbor(unread: Unread, data: Buffer, at: number, deep = 0): number {
  const r: MediaReading = unread.r;
  r.part();
  r.need(deep < MOST_DEEP && at < data.length, "a signed record cut short");
  const kind = data[at] >> 5, short = data[at] & 31, width = short < 24 ? 0 : 2 ** (short - 24);
  // No list, text or bytes without a length.
  r.need(short < 28 && at + 1 + width <= data.length, "a signed record cut short");
  const many = width === 0 ? short : width === 8 ? Number(data.readBigUInt64BE(at + 1)) : data.readUIntBE(at + 1, width);
  let next = at + 1 + width;
  // A number, a mark on a value, or a fraction: any bytes at all.
  if (kind < 2 || kind > 5) { unread.count(1); if (width > 0) unread.take(data.subarray(at + 1, next)); }
  if (kind === 2 || kind === 3) {
    r.need(next + many <= data.length, "a signed record cut short");
    const value = data.subarray(next, next + many);
    if (kind === 3) readString(unread, value);
    // The head of a signature is CBOR in bytes.
    else if (deep === 2 && at < 8 && value[0] >> 5 === 5) r.need(readCbor(unread, value, 0, deep + 1) === value.length, "a signed record with more in it");
    else readBytes(unread, value);
    return next + many;
  }
  if (kind === 4 || kind === 5) for (let i = 0; i < many * (kind - 3); i++) next = readCbor(unread, data, next, deep + 1);
  else if (kind === 6) next = readCbor(unread, data, next, deep + 1);
  return next;
}

const nameAt = (bytes: Buffer, at: number): string => bytes.toString("latin1", at, at + 4);

/** What a box says of itself: its kind, how it is marked, its name, a number, a
 *  hash, and salt in a box of its own. */
function readLabel(unread: Unread, data: Buffer): void {
  const r: MediaReading = unread.r, marks = data[16];
  let at = 17;
  r.need(data.length >= 17 && marks < 32 && KINDS.has(data.toString("hex", 0, 16)), "a signed record's box that is none");
  if (marks & 2) { const end = data.indexOf(0, at); r.need(end >= 0, "a signed record's box that is none"); r.text("signed record", data.subarray(at, end)); at = end + 1; }
  if (marks & 4) { unread.take(data.subarray(at, at + 4)); at += 4; }
  if (marks & 8) { unread.take(data.subarray(at, at + 32)); at += 32; }
  if (marks & 16) {
    const size = data.length >= at + 8 ? data.readUInt32BE(at) : 0;
    r.need(nameAt(data, at + 4) === "c2sh" && size >= 8 && size <= 72 && at + size === data.length, "a signed record's box that is none");
    unread.take(data.subarray(at + 8, at + size));
    at += size;
  }
  r.need(at === data.length, "a signed record's box with more in it");
}

/** The boxes in `data`: a label, then what it is the label of. */
function readBoxes(unread: Unread, data: Buffer, inside: boolean): void {
  const r: MediaReading = unread.r;
  let first = inside, at = 0;
  while (at < data.length) {
    r.part();
    const size = at + 8 <= data.length ? data.readUInt32BE(at) : 0, type = nameAt(data, at + 4), value = data.subarray(at + 8, at + size);
    r.need(size >= 8 && at + size <= data.length && first === (type === "jumd"), "a signed record's box that is none");
    first = false;
    at += size;
    if (type === "jumd") readLabel(unread, value);
    else if (type === "jumb") r.later(() => readBoxes(unread, value, true));
    else if (!inside) r.need(false, "a signed record's box that is not read");
    else if (type === "cbor") r.need(readCbor(unread, value, 0) === value.length, "a signed record with more in it");
    else if (type === "json") r.text("signed record", value);
    // The kind of the picture beside it, and its name.
    else if (type === "bfdb") { r.need(value[0] <= 1, "a signed record's box that is not read"); r.text("signed record", value.subarray(1).toString("latin1").replaceAll("\0", "\n")); }
    else if (type === "bidb") { if (value[0] === 0xff) r.later(() => readJpeg(r, value)); else r.text("signed record", value); }
    else r.need(type === "free" && isZeros(value), "a signed record's box that is not read");
  }
}

export function readSignedRecord(r: MediaReading, data: Buffer): void { readBoxes(new Unread(r), data, false); }
