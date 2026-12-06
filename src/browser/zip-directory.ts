/**
 * A ZIP's table of contents read straight from the file on disk: the
 * end-of-central-directory record, then the central directory itself, and
 * one entry's bytes only when asked for. The archive is never held in memory
 * whole, so a download of any size gets the same inspection
 * (download-zip.ts). Reading it all into memory was why ZIPs over 100 MB used
 * to skip inspection and wait for approval unchecked (2026-12-05).
 *
 * ZIP64 archives (over 4 GB, or over 65,535 entries) are read through their
 * ZIP64 records. Only what the inspection needs is parsed.
 */
import { open, type FileHandle } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const EOCD_MIN = 22;
const EOCD_SEARCH = EOCD_MIN + 0xffff;
const U32_MAX = 0xffffffff;

export interface ZipDirectoryEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
  encrypted: boolean;
  /** Unix mode bits, when the archive was made on Unix. */
  unixMode?: number;
  localHeaderOffset: number;
}

export interface ZipDirectory {
  entries: ZipDirectoryEntry[];
  /** An entry's contents, refused past `maxBytes` expanded. */
  read(entry: ZipDirectoryEntry, maxBytes: number): Promise<Buffer>;
  close(): Promise<void>;
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await file.read(buf, 0, length, position);
  if (bytesRead !== length) throw new Error("Malformed ZIP archive: truncated");
  return buf;
}

function safeNumber(n: bigint, what: string): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Malformed ZIP archive: ${what} out of range`);
  return Number(n);
}

/** Where the central directory is and how many entries it holds. */
async function locateDirectory(file: FileHandle, size: number): Promise<{ offset: number; size: number; count: number }> {
  if (size < EOCD_MIN) throw new Error("Malformed ZIP archive: too short");
  const tailStart = Math.max(0, size - EOCD_SEARCH);
  const tail = await readAt(file, tailStart, size - tailStart);
  let at = -1;
  for (let i = tail.length - EOCD_MIN; i >= 0; i--) if (tail.readUInt32LE(i) === EOCD) { at = i; break; }
  if (at < 0) throw new Error("Malformed ZIP archive: no end-of-central-directory record");
  let count = tail.readUInt16LE(at + 10);
  let dirSize = tail.readUInt32LE(at + 12);
  let dirOffset = tail.readUInt32LE(at + 16);
  if (count === 0xffff || dirSize === U32_MAX || dirOffset === U32_MAX) {
    const loc = at - 20;
    if (loc < 0 || tail.readUInt32LE(loc) !== ZIP64_LOCATOR) throw new Error("Malformed ZIP archive: missing ZIP64 locator");
    const z64 = await readAt(file, safeNumber(tail.readBigUInt64LE(loc + 8), "ZIP64 record offset"), 56);
    if (z64.readUInt32LE(0) !== ZIP64_EOCD) throw new Error("Malformed ZIP archive: bad ZIP64 record");
    count = safeNumber(z64.readBigUInt64LE(32), "entry count");
    dirSize = safeNumber(z64.readBigUInt64LE(40), "directory size");
    dirOffset = safeNumber(z64.readBigUInt64LE(48), "directory offset");
  }
  if (dirOffset + dirSize > size) throw new Error("Malformed ZIP archive: directory lies outside the file");
  return { offset: dirOffset, size: dirSize, count };
}

/** ZIP64 sizes and offset from an entry's extra field, for the ones its header left at 0xFFFFFFFF. */
function zip64Extra(extra: Buffer, e: ZipDirectoryEntry): void {
  for (let i = 0; i + 4 <= extra.length;) {
    const id = extra.readUInt16LE(i);
    const len = extra.readUInt16LE(i + 2);
    if (id === 0x0001) {
      let p = i + 4;
      const next = (what: string): number => {
        if (p + 8 > i + 4 + len) throw new Error("Malformed ZIP archive: short ZIP64 field");
        const v = safeNumber(extra.readBigUInt64LE(p), what);
        p += 8;
        return v;
      };
      if (e.uncompressedSize === U32_MAX) e.uncompressedSize = next("entry size");
      if (e.compressedSize === U32_MAX) e.compressedSize = next("entry size");
      if (e.localHeaderOffset === U32_MAX) e.localHeaderOffset = next("entry offset");
      return;
    }
    i += 4 + len;
  }
}

function parseEntries(dir: Buffer, count: number): ZipDirectoryEntry[] {
  const entries: ZipDirectoryEntry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > dir.length || dir.readUInt32LE(p) !== CENTRAL) throw new Error("Malformed ZIP archive: bad central directory entry");
    const madeBy = dir.readUInt16LE(p + 4);
    const flags = dir.readUInt16LE(p + 8);
    const nameLen = dir.readUInt16LE(p + 28);
    const extraLen = dir.readUInt16LE(p + 30);
    const commentLen = dir.readUInt16LE(p + 32);
    const external = dir.readUInt32LE(p + 38);
    if (p + 46 + nameLen + extraLen + commentLen > dir.length) throw new Error("Malformed ZIP archive: entry runs past the directory");
    const rawName = dir.subarray(p + 46, p + 46 + nameLen);
    const entry: ZipDirectoryEntry = {
      // Bit 11: the name is UTF-8; otherwise it is the DOS code page, read
      // byte for byte so no character is lost to a traversal check.
      name: rawName.toString(flags & 0x0800 ? "utf8" : "latin1"),
      compressedSize: dir.readUInt32LE(p + 20),
      uncompressedSize: dir.readUInt32LE(p + 24),
      method: dir.readUInt16LE(p + 10),
      encrypted: (flags & 0x0001) !== 0,
      ...(madeBy >> 8 === 3 ? { unixMode: external >>> 16 } : {}),
      localHeaderOffset: dir.readUInt32LE(p + 42),
    };
    zip64Extra(dir.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen), entry);
    entries.push(entry);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/**
 * The central directory of the ZIP at `path`. Refused before it is read when
 * it lists more than `maxEntries` entries or is larger than `maxDirectoryBytes`.
 */
export async function openZipDirectory(path: string, limits: { maxEntries: number; maxDirectoryBytes: number }): Promise<ZipDirectory> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const where = await locateDirectory(file, size);
    if (where.count > limits.maxEntries) throw new Error(`ZIP archive has too many entries (${where.count}).`);
    if (where.size > limits.maxDirectoryBytes) throw new Error("ZIP archive's directory is too large.");
    const entries = parseEntries(await readAt(file, where.offset, where.size), where.count);
    return {
      entries,
      async read(entry, maxBytes) {
        if (entry.encrypted) throw new Error("Encrypted archives are not allowed.");
        if (entry.uncompressedSize > maxBytes) throw new Error(`ZIP entry ${entry.name} is too large to read.`);
        const local = await readAt(file, entry.localHeaderOffset, 30);
        if (local.readUInt32LE(0) !== LOCAL) throw new Error("Malformed ZIP archive: bad local header");
        const start = entry.localHeaderOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        if (start + entry.compressedSize > size) throw new Error("Malformed ZIP archive: entry runs past the file");
        const data = await readAt(file, start, entry.compressedSize);
        if (entry.method === 0) return data;
        if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: maxBytes });
        throw new Error(`ZIP entry ${entry.name} uses an unsupported compression method (${entry.method}).`);
      },
      close: () => file.close(),
    };
  } catch (error) {
    await file.close();
    throw error;
  }
}
