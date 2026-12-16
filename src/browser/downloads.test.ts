import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import JSZip from "jszip";
import {
  getDownloadApprovalBinding,
  getRecentDownloads,
  ingestInAppDownload,
  inspectBrowserDownload,
  releaseQuarantinedDownload,
  safeDownloadFilename,
} from "./downloads.js";
import { DETECT_HEAD_BYTES } from "./download-policy.js";
import { sensitivePageActionDecision } from "./guards.js";
import { createBrowserTools } from "../tools/browser-tools/index.js";
import { getApprovalManager } from "../approval-manager.js";
import type { ServerEvent } from "../types.js";
import { handleNavigate, handleSnapshot } from "../tools/browser-tools/navigation.js";
import { handleObserve } from "../tools/browser-tools/observe.js";
import type { BrowserManager } from "./manager.js";
import { CAN_CREATE_FILE_SYMLINK } from "../symlink-capabilities.test-helper.js";

const roots: string[] = [];

function dirs(): { quarantineDir: string; releaseDir: string } {
  const root = mkdtempSync(join(tmpdir(), "lax-browser-download-"));
  roots.push(root);
  return { quarantineDir: join(root, "private-quarantine"), releaseDir: join(root, "released") };
}

/** A one-entry stored ZIP at `path` whose entry is `size` zero bytes, written
 *  sparse: large on disk without being built in memory. Returns its length. */
function storedZipOnDisk(path: string, name: string, size: number): number {
  const rawName = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
  local.writeUInt32LE(size, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(rawName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
  central.writeUInt32LE(size, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(rawName.length, 28);
  const dirOffset = local.length + rawName.length + size;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + rawName.length, 12); eocd.writeUInt32LE(dirOffset, 16);
  writeFileSync(path, Buffer.concat([local, rawName]));
  truncateSync(path, dirOffset);
  appendFileSync(path, Buffer.concat([central, rawName, eocd]));
  return statSync(path).size;
}

function stream(bytes: Buffer | string): Readable {
  return Readable.from([Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)]);
}

async function zip(entries: Record<string, string | Buffer>, compression: "STORE" | "DEFLATE" = "STORE"): Promise<Buffer> {
  const archive = new JSZip();
  for (const [name, value] of Object.entries(entries)) archive.file(name, value);
  return archive.generateAsync({ type: "nodebuffer", compression });
}

function encryptZipHeaders(bytes: Buffer): Buffer {
  const out = Buffer.from(bytes);
  for (const [signature, flagOffset] of [[0x04034b50, 6], [0x02014b50, 8]] as const) {
    let offset = 0;
    while ((offset = out.indexOf(Buffer.from([signature & 0xff, (signature >> 8) & 0xff, (signature >> 16) & 0xff, (signature >> 24) & 0xff]), offset)) >= 0) {
      out.writeUInt16LE(out.readUInt16LE(offset + flagOffset) | 1, offset + flagOffset);
      offset += 4;
    }
  }
  return out;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("browser download quarantine", () => {
  it("sanitizes traversal, reserved names, and unsafe filename characters", () => {
    expect(safeDownloadFilename("../../CON:<report>?.pdf")).toBe("_CON__report__.pdf");
  });

  it("rejects a spoofed extension carrying executable bytes", async () => {
    const paths = dirs();
    const result = await inspectBrowserDownload({
      ...paths, sessionId: "spoof", sourceUrl: "https://files.test/report.pdf?token=secret",
      pageUrl: "https://files.test/private", suggestedFilename: "report.pdf",
      contentType: "application/pdf", stream: stream(Buffer.from("MZfake executable")),
    });
    expect(result.status).toBe("rejected");
    expect(result.reason).toMatch(/executable/i);
    expect(result.sourceUrl).not.toContain("secret");
    expect(result.quarantinePath).toBeUndefined();

    const officePaths = dirs();
    const fakeOffice = await inspectBrowserDownload({
      ...officePaths, sessionId: "fake-office", sourceUrl: "https://files.test/report.docx", pageUrl: "https://files.test/",
      suggestedFilename: "report.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      stream: stream(await zip({ "random.txt": "not an OOXML package" })),
    });
    expect(fakeOffice.status).toBe("rejected");
    expect(fakeOffice.reason).toMatch(/OOXML/i);
  });

  it("records the declared content type for the card and never judges by it", async () => {
    // The party that picks the bytes also picks the header, so agreement
    // between them proves nothing; honest servers mislabel constantly.
    const sheetTypes = `<Types><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>`;
    const cases: Array<[string, string, Buffer | string]> = [
      ["report.pdf", "image/png", "%PDF-1.7\nbody"],
      ["report.pdf", "application/x-pdf", "%PDF-1.7\nbody"],
      ["book.xlsx", "application/vnd.ms-excel", await zip({ "[Content_Types].xml": sheetTypes, "xl/workbook.xml": "<workbook/>" })],
      ["config.json", "text/json", '{"ok": true}'],
      ["notes.txt", "application/octet-stream", "plain notes"],
    ];
    for (const [filename, contentType, bytes] of cases) {
      const paths = dirs();
      const result = await inspectBrowserDownload({
        ...paths, sessionId: "mime", sourceUrl: `https://files.test/${filename}`, pageUrl: "https://files.test/",
        suggestedFilename: filename, contentType, stream: stream(bytes),
      });
      expect(result.status, `${filename} as ${contentType}`).toBe("released");
      expect(result.contentType).toBe(contentType);
    }
  });

  it("releases a file whose declared type is not a media type at all", async () => {
    // A page can give a Blob any string as its type; Google Cloud's console
    // serves service-account keys as "attachment/json". That label claims
    // nothing about the bytes, so it cannot contradict the signature check.
    const paths = dirs();
    const result = await inspectBrowserDownload({
      ...paths, sessionId: "unregistered", sourceUrl: "blob:https://console.cloud.google.com/9df455a7",
      pageUrl: "https://console.cloud.google.com/iam-admin/serviceaccounts", suggestedFilename: "project-key.json",
      contentType: "attachment/json", stream: stream('{"type": "service_account"}'),
    });
    expect(result.status).toBe("released");
    expect(existsSync(join(paths.releaseDir, "project-key.json"))).toBe(true);

    const spoof = dirs();
    const stillChecked = await inspectBrowserDownload({
      ...spoof, sessionId: "unregistered-exe", sourceUrl: "blob:https://files.test/1", pageUrl: "https://files.test/",
      suggestedFilename: "notes.json", contentType: "attachment/json", stream: stream(Buffer.from("MZsetup")),
    });
    expect(stillChecked.status).toBe("rejected");
    expect(stillChecked.reason).toMatch(/executable/i);
  });

  it("removes interrupted partial files", async () => {
    const interrupted = dirs();
    async function* partial(): AsyncGenerator<Buffer> {
      yield Buffer.from("partial");
      throw new Error("connection reset");
    }
    await expect(inspectBrowserDownload({
      ...interrupted, sessionId: "partial", sourceUrl: "https://files.test/a.txt", pageUrl: "https://files.test/",
      suggestedFilename: "a.txt", contentType: "text/plain", stream: Readable.from(partial()),
    })).rejects.toThrow("connection reset");
    expect(existsSync(interrupted.quarantineDir) ? readdirSync(interrupted.quarantineDir) : []).toEqual([]);
  });

  it("rejects executables and holds archives for approval-bound release", async () => {
    const executablePaths = dirs();
    const executable = await inspectBrowserDownload({
      ...executablePaths, sessionId: "danger", sourceUrl: "https://files.test/setup.exe", pageUrl: "https://files.test/",
      suggestedFilename: "setup.exe", contentType: "application/octet-stream", stream: stream(Buffer.from("MZsetup")),
    });
    expect(executable.status).toBe("rejected");

    const archivePaths = dirs();
    const archiveBytes = await zip({ "data.txt": "archive data" });
    const archive = await inspectBrowserDownload({
      ...archivePaths, sessionId: "archive", sourceUrl: "https://files.test/data.zip", pageUrl: "https://files.test/",
      suggestedFilename: "data.zip", contentType: "application/zip",
      stream: stream(archiveBytes),
    });
    expect(archive.status).toBe("quarantined");
    expect(existsSync(join(archivePaths.releaseDir, "data.zip"))).toBe(false);
    const binding = getDownloadApprovalBinding("archive", archive.id);
    const released = await releaseQuarantinedDownload("archive", archive.id, binding, archivePaths.releaseDir);
    expect(released.status).toBe("released");
    expect(readFileSync(released.releasePath!)).toEqual(archiveBytes);
  });

  it("parses OOXML central-directory structure and rejects malformed, encrypted, traversal, and bomb archives", async () => {
    const contentTypes = `<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
    const validPaths = dirs();
    const valid = await inspectBrowserDownload({
      ...validPaths, sessionId: "docx", sourceUrl: "https://files.test/a.docx", pageUrl: "https://files.test/",
      suggestedFilename: "a.docx", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      stream: stream(await zip({ "[Content_Types].xml": contentTypes, "word/document.xml": "<document/>" })),
    });
    expect(valid.status).toBe("released");

    const cases: Array<[string, Buffer, RegExp]> = [
      ["malformed", Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]), /malformed/i],
      ["encrypted", encryptZipHeaders(await zip({ "a.txt": "secret" })), /encrypted/i],
      ["traversal", await zip({ "../escape.txt": "bad" }), /traversal/i],
      ["bomb", await zip({ "huge.txt": Buffer.alloc(11 * 1024 * 1024) }, "DEFLATE"), /zip bomb|expansion ratio/i],
    ];
    for (const [name, bytes, reason] of cases) {
      const paths = dirs();
      const result = await inspectBrowserDownload({
        ...paths, sessionId: name, sourceUrl: `https://files.test/${name}.zip`, pageUrl: "https://files.test/",
        suggestedFilename: `${name}.zip`, contentType: "application/zip", stream: stream(bytes),
      });
      expect(result.status, name).toBe("rejected");
      expect(result.reason, name).toMatch(reason);
    }
  });

  // An Expo preview build was refused as "zip content under a spoofed name",
  // so a phone build could not be downloaded at all (2026-11-26).
  it("releases an Android app laid out as one, and refuses a plain zip renamed .apk", async () => {
    const apkPaths = dirs();
    const apk = await inspectBrowserDownload({
      ...apkPaths, sessionId: "apk", sourceUrl: "https://wf-artifacts.eascdn.net/application-3646f735.apk", pageUrl: "https://expo.dev/",
      suggestedFilename: "application-3646f735.apk", contentType: "application/vnd.android.package-archive",
      stream: stream(await zip({ "AndroidManifest.xml": "manifest", "classes.dex": "dex", "res/a.xml": "<a/>" })),
    });
    expect(apk.status, apk.reason).toBe("released");
    expect(apk.detectedType).toBe("zip");

    const fakePaths = dirs();
    const fake = await inspectBrowserDownload({
      ...fakePaths, sessionId: "fake-apk", sourceUrl: "https://files.test/app.apk", pageUrl: "https://files.test/",
      suggestedFilename: "app.apk", contentType: "application/octet-stream", stream: stream(await zip({ "readme.txt": "hi" })),
    });
    expect(fake.status).toBe("rejected");
    expect(fake.reason).toMatch(/Android package is missing AndroidManifest\.xml and classes\.dex/);
  });

  it("never auto-releases arbitrary ZIPs named as OpenDocument files", async () => {
    const types: Array<[string, string]> = [
      ["odt", "application/vnd.oasis.opendocument.text"],
      ["ods", "application/vnd.oasis.opendocument.spreadsheet"],
      ["odp", "application/vnd.oasis.opendocument.presentation"],
    ];
    for (const [extension, contentType] of types) {
      const paths = dirs();
      const result = await inspectBrowserDownload({
        ...paths, sessionId: `odf-${extension}`, sourceUrl: `https://files.test/arbitrary.${extension}`,
        pageUrl: "https://files.test/", suggestedFilename: `arbitrary.${extension}`, contentType,
        stream: stream(await zip({ "arbitrary.txt": "not an OpenDocument package" })),
      });
      expect(result.status, extension).toBe("quarantined");
      expect(result.reason, extension).toMatch(/OpenDocument.*approval/i);
      expect(result.quarantinePath, extension).toBeTruthy();
      expect(existsSync(join(paths.releaseDir, `arbitrary.${extension}`)), extension).toBe(false);
    }
  });

  it("binds release to exact metadata and rejects changed quarantine bytes", async () => {
    const changedPaths = dirs();
    const changed = await inspectBrowserDownload({
      ...changedPaths, sessionId: "changed", sourceUrl: "https://files.test/a.zip", pageUrl: "https://files.test/",
      suggestedFilename: "a.zip", contentType: "application/zip", stream: stream(await zip({ "a.txt": "original" })),
    });
    const changedBinding = getDownloadApprovalBinding("changed", changed.id);
    await expect(releaseQuarantinedDownload("changed", changed.id, { ...changedBinding, size: changedBinding.size + 1 }, changedPaths.releaseDir)).rejects.toThrow(/metadata/i);

    const tamperedPaths = dirs();
    const tampered = await inspectBrowserDownload({
      ...tamperedPaths, sessionId: "tampered", sourceUrl: "https://files.test/a.zip", pageUrl: "https://files.test/",
      suggestedFilename: "a.zip", contentType: "application/zip", stream: stream(await zip({ "a.txt": "original" })),
    });
    const tamperedBinding = getDownloadApprovalBinding("tampered", tampered.id);
    writeFileSync(tampered.quarantinePath!, Buffer.alloc(tampered.size, 0x41));
    await expect(releaseQuarantinedDownload("tampered", tampered.id, tamperedBinding, tamperedPaths.releaseDir)).rejects.toThrow(/digest|changed/i);
    expect(existsSync(join(tamperedPaths.releaseDir, "a.zip"))).toBe(false);
  });

  it.skipIf(!CAN_CREATE_FILE_SYMLINK)("rejects symlinked quarantine bytes", async () => {
    const symlinkPaths = dirs();
    const symlinked = await inspectBrowserDownload({
      ...symlinkPaths, sessionId: "symlink", sourceUrl: "https://files.test/a.zip", pageUrl: "https://files.test/",
      suggestedFilename: "a.zip", contentType: "application/zip", stream: stream(await zip({ "a.txt": "original" })),
    });
    const symlinkBinding = getDownloadApprovalBinding("symlink", symlinked.id);
    const moved = `${symlinked.quarantinePath}.moved`;
    renameSync(symlinked.quarantinePath!, moved);
    symlinkSync(moved, symlinked.quarantinePath!);
    await expect(releaseQuarantinedDownload("symlink", symlinked.id, symlinkBinding, symlinkPaths.releaseDir)).rejects.toThrow(/regular file|symbolic/i);
  });

  it("releases text under any non-executable name, in UTF-8, UTF-16 or a single-byte encoding", async () => {
    const cases: Array<[string, Buffer | string]> = [
      ["deploy.yaml", "replicas: 3\nimage: app:1\n"],
      ["export.tsv", "id\tname\n1\tada\n"],
      ["schema.sql", "CREATE TABLE t (id INTEGER PRIMARY KEY);\n"],
      ["invite.ics", "BEGIN:VCALENDAR\nEND:VCALENDAR\n"],
      ["feed.xml", '<?xml version="1.0"?><rss><channel><title>plain</title></channel></rss>'],
      ["latin1.csv", Buffer.from("nom,ville\nRenée,Orléans\n", "latin1")],
      ["utf16-no-bom.csv", Buffer.from("name,value\r\nfoo,1\r\n", "utf16le")],
      ["utf16-bom.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("héllo wörld", "utf16le")])],
      ["utf8-cut.md", Buffer.from("é".repeat(DETECT_HEAD_BYTES), "utf8")],
      ["empty.txt", Buffer.alloc(0)],
    ];
    for (const [filename, bytes] of cases) {
      const paths = dirs();
      const result = await inspectBrowserDownload({
        ...paths, sessionId: "text", sourceUrl: `https://files.test/${filename}`, pageUrl: "https://files.test/",
        suggestedFilename: filename, stream: stream(bytes),
      });
      expect(result.status, filename).toBe("released");
      expect(result.detectedType, filename).toBe("text");
      expect(existsSync(join(paths.releaseDir, filename)), filename).toBe(true);
    }
  });

  it("holds markup a browser would execute, by name or by content, for approval", async () => {
    const cases: Array<[string, Buffer | string]> = [
      ["logo.svg", '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'],
      ["page.xhtml", "<p>no script here</p>"],
      ["feed.xml", '<?xml version="1.0"?><rss><item><script>alert(1)</script></item></rss>'],
      ["feed16.xml", Buffer.from("<rss><item><script>alert(1)</script></item></rss>", "utf16le")],
      ["readme.txt", "<!DOCTYPE html><html><body>hi</body></html>"],
      ["manifest.xml", '<a href="javascript:void(0)">x</a>'],
    ];
    for (const [filename, bytes] of cases) {
      const paths = dirs();
      const result = await inspectBrowserDownload({
        ...paths, sessionId: "markup", sourceUrl: `https://files.test/${filename}`, pageUrl: "https://files.test/",
        suggestedFilename: filename, stream: stream(bytes),
      });
      expect(result.status, filename).toBe("quarantined");
      expect(result.reason, filename).toMatch(/Active HTML or script content/);
      expect(result.quarantinePath, filename).toBeDefined();
    }
  });

  it("holds script source for approval and still rejects what the OS runs on open", async () => {
    const paths = dirs();
    const source = await inspectBrowserDownload({
      ...paths, sessionId: "source", sourceUrl: "https://files.test/tool.py", pageUrl: "https://files.test/",
      suggestedFilename: "tool.py", stream: stream("print('hi')\n"),
    });
    expect(source.status).toBe("quarantined");
    expect(source.reason).toMatch(/Script source/);

    for (const filename of ["open.lnk", "share.scf", "go.url", "app.hta", "run.vbe", "w.wsf", "x.jse", "p.psm1", "fix.reg", "c.cpl", "m.msc"]) {
      const result = await inspectBrowserDownload({
        ...dirs(), sessionId: "named-exe", sourceUrl: `https://files.test/${filename}`, pageUrl: "https://files.test/",
        suggestedFilename: filename, stream: stream("[InternetShortcut]\nURL=file://evil/x\n"),
      });
      expect(result.status, filename).toBe("rejected");
      expect(result.reason, filename).toMatch(/executable/i);
      expect(result.quarantinePath, filename).toBeUndefined();
    }
  });

  it("holds unrecognised binary for digest-bound release; executables by signature or name stay rejected", async () => {
    const mp3 = Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x21", "latin1"), Buffer.alloc(40, 0), Buffer.from([0xff, 0xfb, 0x90, 0x64])]);
    for (const filename of ["song.mp3", "model.gguf", "font.woff2", "bundle.tar.gz"]) {
      const paths = dirs();
      const result = await inspectBrowserDownload({
        ...paths, sessionId: "binary", sourceUrl: `https://files.test/${filename}`, pageUrl: "https://files.test/",
        suggestedFilename: filename, contentType: "application/octet-stream", stream: stream(mp3),
      });
      expect(result.status, filename).toBe("quarantined");
      expect(result.detectedType, filename).toBe("binary");
      expect(result.reason, filename).toMatch(/Unrecognised binary content/);
      const binding = getDownloadApprovalBinding("binary", result.id);
      const released = await releaseQuarantinedDownload("binary", result.id, binding, paths.releaseDir);
      expect(readFileSync(released.releasePath!)).toEqual(mp3);
    }

    const cases: Array<[string, Buffer]> = [
      ["song.mp3", Buffer.from("MZ\x90\x00payload", "latin1")],
      ["lib.so", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])],
      ["tool.exe", Buffer.from("plain text under an executable name", "utf16le")],
      ["tool.exe", Buffer.from("café", "latin1")],
    ];
    for (const [filename, bytes] of cases) {
      const result = await inspectBrowserDownload({
        ...dirs(), sessionId: "exe", sourceUrl: `https://files.test/${filename}`, pageUrl: "https://files.test/",
        suggestedFilename: filename, stream: stream(bytes),
      });
      expect(result.status, filename).toBe("rejected");
      expect(result.reason, filename).toMatch(/executable/i);
    }
  });

  it("holds a recognised signature under a name that promises another, and releases images under any image name", async () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const photo = await inspectBrowserDownload({
      ...dirs(), sessionId: "image-name", sourceUrl: "https://files.test/photo.jpg", pageUrl: "https://files.test/",
      suggestedFilename: "photo.jpg", contentType: "image/jpeg", stream: stream(png),
    });
    expect(photo.status).toBe("released");

    const cases: Array<[string, Buffer | string]> = [
      ["data.json", "%PDF-1.7\nnot json"],
      ["scan.pdf", png],
      ["report.docx", "just text under an Office name"],
      ["song.mp3", png],
    ];
    for (const [filename, bytes] of cases) {
      const result = await inspectBrowserDownload({
        ...dirs(), sessionId: "mismatch", sourceUrl: `https://files.test/${filename}`, pageUrl: "https://files.test/",
        suggestedFilename: filename, stream: stream(bytes),
      });
      expect(result.status, filename).toBe("quarantined");
      expect(result.reason, filename).toMatch(/does not match detected/);
    }

    const epub = await inspectBrowserDownload({
      ...dirs(), sessionId: "epub", sourceUrl: "https://files.test/book.epub", pageUrl: "https://files.test/",
      suggestedFilename: "book.epub", contentType: "application/epub+zip", stream: stream(await zip({ mimetype: "application/epub+zip" })),
    });
    expect(epub.status).toBe("quarantined");
    expect(epub.reason).toMatch(/Archive downloads/);
  });

  it("releases a normal safe file only after checks pass", async () => {
    const paths = dirs();
    const result = await inspectBrowserDownload({
      ...paths, sessionId: "safe", sourceUrl: "https://files.test/report.pdf", pageUrl: "https://files.test/",
      suggestedFilename: "report.pdf", contentType: "application/pdf", stream: stream("%PDF-1.7\nsafe"),
    });
    expect(result.status).toBe("released");
    expect(readFileSync(result.releasePath!, "utf8")).toBe("%PDF-1.7\nsafe");
    expect(result.metadataPath).toContain(paths.quarantineDir);
  });
});

describe("in-app download ingest (desktop quarantine → canonical records)", () => {
  /** A desktop-quarantined ".part" file plus fresh server-side dirs. */
  function desktopEntry(id: string, filename: string, mime: string, bytes: Buffer | string) {
    const root = mkdtempSync(join(tmpdir(), "lax-inapp-ingest-"));
    roots.push(root);
    const savePath = join(root, `${id}.part`);
    writeFileSync(savePath, bytes);
    return {
      dirs: { quarantineDir: join(root, "srv-quarantine"), releaseDir: join(root, "srv-release") },
      entry: {
        id, url: `https://files.test/${filename}?token=secret`, pageUrl: "https://files.test/page",
        filename, mime, bytes: Buffer.byteLength(bytes), state: "completed", savePath,
      },
    };
  }

  // Each of these writes a file over 100 MiB, then the pipeline copies and
  // hashes it into quarantine: some 300 MiB of disk work, which on a busy
  // Windows CI runner ran past the 15 s default (2026-12-16).
  const LARGE_FILE_MS = 60_000;

  it("releases a PDF above the old 100 MiB cap", async () => {
    const { entry, dirs } = desktopEntry("desk-large-pdf", "report.pdf", "application/pdf", "%PDF-1.7\n");
    entry.bytes = 100 * 1024 * 1024 + 1;
    truncateSync(entry.savePath, entry.bytes);

    const record = await ingestInAppDownload("inapp-large", entry, dirs);

    expect(record).toMatchObject({ status: "released", size: entry.bytes });
    expect(statSync(record!.releasePath!).size).toBe(entry.bytes);
    expect(existsSync(entry.savePath)).toBe(false);
  }, LARGE_FILE_MS);

  // A ZIP over 100 MiB used to skip inspection and wait for approval unchecked,
  // so padding a hostile archive past it turned "rejected" into "approve to
  // release" (2026-12-05). The directory is read from disk, so size changes nothing.
  it("inspects a ZIP above 100 MiB like any other: a hostile one is rejected", async () => {
    const { entry, dirs } = desktopEntry("desk-large-evil", "bundle.zip", "application/zip", "");
    entry.bytes = storedZipOnDisk(entry.savePath, "../outside.txt", 100 * 1024 * 1024 + 1);

    const record = await ingestInAppDownload("inapp-large-evil", entry, dirs);

    expect(record).toMatchObject({ status: "rejected", reason: expect.stringContaining("path traversal") });
    expect(existsSync(entry.savePath)).toBe(false);
  }, LARGE_FILE_MS);

  it("an ordinary ZIP above 100 MiB is inspected and held as an archive, not as too large", async () => {
    const { entry, dirs } = desktopEntry("desk-large-zip", "bundle.zip", "application/zip", "");
    entry.bytes = storedZipOnDisk(entry.savePath, "data/blob.bin", 100 * 1024 * 1024 + 1);

    const record = await ingestInAppDownload("inapp-large-zip", entry, dirs);

    expect(record).toMatchObject({ status: "quarantined", size: entry.bytes, reason: "Archive downloads requires explicit approval before release." });
    expect(statSync(record!.quarantinePath!).size).toBe(entry.bytes);
  }, LARGE_FILE_MS);

  it("runs the ONE canonical inspection pipeline: safe pdf releases, zip quarantines, executable rejects", async () => {
    const pdf = desktopEntry("desk-pdf-1", "report.pdf", "application/pdf", "%PDF-1.7\nin-app");
    const released = await ingestInAppDownload("inapp-a", pdf.entry, pdf.dirs);
    expect(released?.status).toBe("released");
    expect(readFileSync(released!.releasePath!, "utf8")).toBe("%PDF-1.7\nin-app");
    expect(released?.sourceUrl).not.toContain("secret"); // same URL privacy law
    expect(existsSync(pdf.entry.savePath)).toBe(false);  // desktop .part consumed

    const zipped = desktopEntry("desk-zip-1", "data.zip", "application/zip", await zip({ "a.txt": "zzz" }));
    const quarantined = await ingestInAppDownload("inapp-a", zipped.entry, zipped.dirs);
    expect(quarantined?.status).toBe("quarantined");
    expect(quarantined?.reason).toMatch(/approval/i);
    expect(existsSync(zipped.entry.savePath)).toBe(false);

    const exe = desktopEntry("desk-exe-1", "setup.exe", "application/octet-stream", Buffer.from("MZsetup"));
    const rejected = await ingestInAppDownload("inapp-a", exe.entry, exe.dirs);
    expect(rejected?.status).toBe("rejected");
    expect(rejected?.reason).toMatch(/executable/i);
    expect(existsSync(exe.entry.savePath)).toBe(false);
  });

  it("is idempotent by desktop id: a re-push (at-least-once outbox) never double-records", async () => {
    const a = desktopEntry("desk-dupe-1", "a.pdf", "application/pdf", "%PDF-1.7\nonce");
    const first = await ingestInAppDownload("inapp-dupe", a.entry, a.dirs);
    expect(first?.status).toBe("released");
    const again = await ingestInAppDownload("inapp-dupe", a.entry, a.dirs);
    expect(again).toBeNull();
    expect(getRecentDownloads("inapp-dupe")).toHaveLength(1);
  });

  it("non-completed terminal states land exactly one FAILED record and consume the partial", async () => {
    const bad = desktopEntry("desk-int-1", "half.pdf", "application/pdf", "%PDF-1.7\nhal");
    bad.entry.state = "interrupted";
    const record = await ingestInAppDownload("inapp-fail", bad.entry, bad.dirs);
    expect(record?.status).toBe("failed");
    expect(record?.reason).toMatch(/interrupted/);
    expect(existsSync(bad.entry.savePath)).toBe(false);
    expect(await ingestInAppDownload("inapp-fail", bad.entry, bad.dirs)).toBeNull();
    expect(getRecentDownloads("inapp-fail")).toHaveLength(1);
  });

  it("a missing desktop file records a FAILED entry instead of throwing", async () => {
    const ghost = desktopEntry("desk-ghost-1", "gone.pdf", "application/pdf", "%PDF-1.7\nx");
    rmSync(ghost.entry.savePath);
    const record = await ingestInAppDownload("inapp-ghost", ghost.entry, ghost.dirs);
    expect(record?.status).toBe("failed");
    expect(record?.reason).toMatch(/Download failed/);
  });

  it("approval binding + digest-bound release round-trips for an in-app record exactly like CDP", async () => {
    const zipped = desktopEntry("desk-rel-1", "data.zip", "application/zip", await zip({ "a.txt": "bound bytes" }));
    const record = await ingestInAppDownload("inapp-rel", zipped.entry, zipped.dirs);
    expect(record?.status).toBe("quarantined");
    const binding = getDownloadApprovalBinding("inapp-rel", record!.id);
    expect(binding.digest).toBe(record!.digest);
    // Tampered binding refused (double-digest law holds for in-app records).
    await expect(
      releaseQuarantinedDownload("inapp-rel", record!.id, { ...binding, size: binding.size + 1 }, zipped.dirs.releaseDir),
    ).rejects.toThrow(/metadata/i);
    const released = await releaseQuarantinedDownload("inapp-rel", record!.id, binding, zipped.dirs.releaseDir);
    expect(released.status).toBe("released");
    expect(existsSync(released.releasePath!)).toBe(true);
    // Session scoping: another session can't see or bind this record.
    expect(getRecentDownloads("other-session")).toHaveLength(0);
    expect(() => getDownloadApprovalBinding("other-session", record!.id)).toThrow(/not found/i);
  });
});

describe("browser sensitive-page gates", () => {
  it("requires approval for high-risk financial and admin actions", () => {
    expect(sensitivePageActionDecision("https://paypal.com/myaccount/payments", "click").disposition).toBe("approval-required");
    expect(sensitivePageActionDecision("https://console.aws.amazon.com/console/home", "fill").disposition).toBe("approval-required");
  });

  it("gates secret-reading actions without exposing a recovery URL token", () => {
    // Real config default is browserSecrecy="ask": secret reads are
    // approval-gated — never a silent "allow". The full level ladder
    // (blocked at guarded/lockdown, allow at open) is pinned in
    // sensitive-pages.test.ts.
    const decision = sensitivePageActionDecision("https://vault.bitwarden.com/passwords?token=secret", "extract");
    expect(decision.disposition).toBe("approval-required");
    expect(JSON.stringify(decision)).not.toContain("token=secret");
    expect(sensitivePageActionDecision("https://vault.bitwarden.com/passwords", "snapshot").disposition).toBe("approval-required");
    expect(sensitivePageActionDecision("https://example.com/account-recovery/token-value", "observe").disposition).toBe("approval-required");
    // Console output and request URLs are page-controlled channels — the
    // perception reads are secret-reading actions on vault-ish pages too.
    expect(sensitivePageActionDecision("https://vault.bitwarden.com/passwords", "read_console").disposition).toBe("approval-required");
    expect(sensitivePageActionDecision("https://vault.bitwarden.com/passwords", "read_network").disposition).toBe("approval-required");
  });

  it("withholds navigation auto-snapshots, snapshots, and observations on secret-bearing pages", async () => {
    let url = "https://example.com/";
    const snapshot = vi.fn(async () => "SECRET DOM VALUE");
    const manager = {
      getCurrentUrl: () => url,
      navigate: async () => { url = "https://example.com/account-recovery/token-value?secret=yes"; return "SECRET NAV TITLE"; },
      snapshot,
      observe: vi.fn(async () => { throw new Error("observe must not run"); }),
    } as unknown as BrowserManager;
    const nav = await handleNavigate(manager, { url: "https://example.com/account-recovery/token-value?secret=yes" }, undefined);
    expect(nav.content).toContain("SENSITIVE PAGE CONTENT WITHHELD");
    expect(nav.content).not.toMatch(/SECRET|token-value|secret=yes/);
    expect(snapshot).not.toHaveBeenCalled();
    expect((await handleSnapshot(manager)).status).toBe("blocked");
    expect((await handleObserve(manager)).status).toBe("blocked");
  });

  it("does not release downloads when no interactive approval channel exists; the refusal is marked for the user's inbox", async () => {
    const paths = dirs();
    const archive = await inspectBrowserDownload({
      ...paths, sessionId: "approval-test", sourceUrl: "https://files.test/held.zip", pageUrl: "https://files.test/",
      suggestedFilename: "held.zip", contentType: "application/zip", stream: stream(await zip({ "a.txt": "held" })),
    });
    const browser = createBrowserTools()[0];
    const result = await browser.execute({ action: "release_download", download_id: archive.id, _sessionId: "approval-test" });
    expect(result.status).toBe("blocked");
    expect(result.content).toMatch(/explicit user approval/i);
    expect(String(result.metadata?.needsUser)).toContain(archive.id);
  });

  it("an unknown download id is refused as not releasable before any approval question", async () => {
    const browser = createBrowserTools()[0];
    const result = await browser.execute({ action: "release_download", download_id: "dl-test", _sessionId: "approval-test" });
    expect(result.status).toBe("blocked");
    expect(result.metadata?.browserStatus).toBe("not-releasable");
    expect(result.metadata?.needsUser).toBeUndefined();
  });

  it("binds the interactive approval card to inspected digest, size, and type metadata", async () => {
    const paths = dirs();
    const archive = await inspectBrowserDownload({
      ...paths, sessionId: "approval-binding", sourceUrl: "https://files.test/bound.zip", pageUrl: "https://files.test/",
      suggestedFilename: "bound.zip", contentType: "application/zip", stream: stream(await zip({ "a.txt": "bound" })),
    });
    const events: ServerEvent[] = [];
    const browser = createBrowserTools()[0];
    const pending = browser.execute({
      action: "release_download", download_id: archive.id, _sessionId: "approval-binding",
      _toolCallId: "release-bound", _onEvent: (event: ServerEvent) => events.push(event),
    });
    await vi.waitFor(() => expect(events.some((event) => event.type === "approval_requested")).toBe(true));
    const request = events.find((event) => event.type === "approval_requested");
    if (!request || request.type !== "approval_requested") throw new Error("approval event missing");
    const preview = JSON.parse(request.argsPreview) as Record<string, unknown>;
    expect(preview).toMatchObject({
      download_id: archive.id,
      digest: archive.digest,
      size: archive.size,
      filename: archive.filename,
      content_type: "application/zip",
      detected_type: "zip",
    });
    getApprovalManager().resolveApproval(request.approvalId, false);
    expect((await pending).status).toBe("declined");
  });
});
