import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { openZipDirectory } from "./zip-directory.js";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

async function onDisk(build: (zip: JSZip) => void, patch?: (bytes: Buffer) => void): Promise<string> {
  const zip = new JSZip();
  build(zip);
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  patch?.(bytes);
  const root = mkdtempSync(join(tmpdir(), "lax-zip-dir-"));
  roots.push(root);
  const path = join(root, "a.zip");
  writeFileSync(path, bytes);
  return path;
}

const limits = { maxEntries: 100, maxDirectoryBytes: 1024 * 1024 };

describe("openZipDirectory", () => {
  it("lists every entry with its sizes and reads one back, deflated", async () => {
    const text = "<Types>".repeat(500);
    const path = await onDisk((z) => { z.file("[Content_Types].xml", text); z.file("word/document.xml", "<w/>"); });
    const dir = await openZipDirectory(path, limits);
    try {
      expect(dir.entries.map((e) => e.name).sort()).toEqual(["[Content_Types].xml", "word/", "word/document.xml"]);
      const types = dir.entries.find((e) => e.name === "[Content_Types].xml")!;
      expect(types.uncompressedSize).toBe(text.length);
      expect(types.compressedSize).toBeLessThan(text.length);
      expect((await dir.read(types, 1024 * 1024)).toString()).toBe(text);
      await expect(dir.read(types, 10)).rejects.toThrow(/too large to read/);
    } finally { await dir.close(); }
  });

  it("keeps a name's `..` exactly as written, for the traversal check", async () => {
    const path = await onDisk((z) => { z.file("ok.txt", "x"); }, (bytes) => {
      // Rename "ok.txt" to "../a.x" (same length) in both headers.
      let at = 0;
      while ((at = bytes.indexOf("ok.txt", at)) >= 0) { bytes.write("../a.x", at); at++; }
    });
    const dir = await openZipDirectory(path, limits);
    try { expect(dir.entries[0].name).toBe("../a.x"); } finally { await dir.close(); }
  });

  it("marks an encrypted entry and refuses to read it", async () => {
    const path = await onDisk((z) => { z.file("secret.txt", "x"); }, (bytes) => {
      const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      bytes.writeUInt16LE(bytes.readUInt16LE(central + 8) | 1, central + 8);
    });
    const dir = await openZipDirectory(path, limits);
    try {
      expect(dir.entries[0].encrypted).toBe(true);
      await expect(dir.read(dir.entries[0], 1024)).rejects.toThrow(/Encrypted/);
    } finally { await dir.close(); }
  });

  it("refuses a directory listing more entries than allowed before reading it", async () => {
    const path = await onDisk((z) => { for (let i = 0; i < 5; i++) z.file(`f${i}.txt`, "x"); });
    await expect(openZipDirectory(path, { ...limits, maxEntries: 4 })).rejects.toThrow(/too many entries \(5\)/);
  });

  it("refuses bytes that are not a ZIP", async () => {
    const root = mkdtempSync(join(tmpdir(), "lax-zip-dir-"));
    roots.push(root);
    writeFileSync(join(root, "x.zip"), "PK\u0003\u0004 not really a zip at all");
    await expect(openZipDirectory(join(root, "x.zip"), limits)).rejects.toThrow(/Malformed ZIP archive/);
  });
});
