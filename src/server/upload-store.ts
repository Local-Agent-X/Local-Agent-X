// How an uploaded file is accepted and stored: the one place that says which file
// types are refused, which must start with their type's signature, and what name a
// stored file gets. /api/upload (a whole file, multipart) and /api/upload/parts (a big
// file the phone sends in pieces, upload-parts.ts) both store through it.
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const UPLOAD_MAGIC: Record<string, Buffer[]> = {
  png: [Buffer.from([0x89, 0x50, 0x4E, 0x47])],
  jpg: [Buffer.from([0xFF, 0xD8, 0xFF])],
  jpeg: [Buffer.from([0xFF, 0xD8, 0xFF])],
  gif: [Buffer.from("GIF87a"), Buffer.from("GIF89a")],
  webp: [Buffer.from("RIFF")], bmp: [Buffer.from("BM")], pdf: [Buffer.from("%PDF")],
};
const BLOCKED_UPLOAD_EXTENSIONS = new Set(["exe", "sh", "bat", "cmd", "com", "ps1", "vbs", "js", "msi", "dll", "so"]);

export interface StoredUpload { name: string; url: string; size: number; isImage: boolean }

/** A file name's extension as stored: lower case, letters and digits only. */
export function uploadExtension(filename: string | undefined): string {
  return (filename?.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Why a file of this name may not be uploaded at all, or null. Checked before any
 *  bytes arrive when they come in pieces. */
export function refusedUploadType(filename: string | undefined): string | null {
  const ext = uploadExtension(filename);
  return BLOCKED_UPLOAD_EXTENSIONS.has(ext) ? `File type .${ext} not allowed` : null;
}

/** Check a file and store it under the uploads folder by its content hash. */
export function storeUpload(
  uploadsDir: string,
  filename: string | undefined,
  data: Buffer,
): { ok: true; file: StoredUpload } | { ok: false; error: string } {
  const refused = refusedUploadType(filename);
  if (refused) return { ok: false, error: refused };
  const ext = uploadExtension(filename);
  const signatures = UPLOAD_MAGIC[ext];
  if (signatures && !signatures.some(sig => data.length >= sig.length && data.subarray(0, sig.length).equals(sig))) {
    return { ok: false, error: `File ${filename} doesn't match type .${ext}` };
  }
  const safeName = `${createHash("sha256").update(data).digest("hex")}.${ext}`;
  const destination = join(uploadsDir, safeName);
  if (!existsSync(destination)) writeFileSync(destination, data);
  return {
    ok: true,
    file: {
      name: filename || safeName,
      url: `/uploads/${safeName}`,
      size: data.length,
      isImage: /^(png|jpg|jpeg|gif|webp|svg|bmp)$/.test(ext),
    },
  };
}
