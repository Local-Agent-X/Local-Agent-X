import { extname } from "node:path";
import { openZipDirectory, type ZipDirectory, type ZipDirectoryEntry } from "./zip-directory.js";

const MAX_ENTRIES = 10_000;
const MAX_ENTRY_UNCOMPRESSED = 250 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED = 500 * 1024 * 1024;
const MAX_EXPANSION_RATIO = 100;
const MAX_CONTENT_TYPES_BYTES = 1024 * 1024;
/** A directory this large lists far more than MAX_ENTRIES names. */
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;

export interface ZipInspection {
  macroEnabled: boolean;
  entryCount: number;
  compressedBytes: number;
  uncompressedBytes: number;
}

function unsafeEntryName(name: string): boolean {
  const normalized = name.replace(/\\/g, "/");
  return /[\x00-\x1f]/.test(normalized) || normalized.startsWith("/") || /^[a-z]:\//i.test(normalized) || normalized.split("/").some((part) => part === "..");
}

function zipError(error: unknown): Error {
  const message = (error as Error).message || String(error);
  if (/encrypt/i.test(message)) return new Error("Encrypted archives are not allowed.");
  return new Error(`Malformed ZIP archive: ${message}`);
}

const OOXML: Record<string, { root: string; main: string; contentType: string }> = {
  ".docx": {
    root: "word/", main: "word/document.xml",
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
  },
  ".xlsx": {
    root: "xl/", main: "xl/workbook.xml",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
  },
  ".pptx": {
    root: "ppt/", main: "ppt/presentation.xml",
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
  },
  ".docm": {
    root: "word/", main: "word/document.xml",
    contentType: "application/vnd.ms-word.document.macroEnabled.main+xml",
  },
  ".xlsm": {
    root: "xl/", main: "xl/workbook.xml",
    contentType: "application/vnd.ms-excel.sheet.macroEnabled.main+xml",
  },
  ".xlam": {
    root: "xl/", main: "xl/workbook.xml",
    contentType: "application/vnd.ms-excel.addin.macroEnabled.main+xml",
  },
  ".pptm": {
    root: "ppt/", main: "ppt/presentation.xml",
    contentType: "application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml",
  },
};

export async function inspectZipFile(path: string, filename: string): Promise<ZipInspection> {
  let zip: ZipDirectory;
  try {
    zip = await openZipDirectory(path, { maxEntries: MAX_ENTRIES, maxDirectoryBytes: MAX_DIRECTORY_BYTES });
  } catch (error) {
    throw zipError(error);
  }
  try {
    return await inspectEntries(zip, filename);
  } finally {
    await zip.close();
  }
}

async function inspectEntries(zip: ZipDirectory, filename: string): Promise<ZipInspection> {
  const { entries } = zip;
  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let macroEnabled = false;
  const names = new Map<string, ZipDirectoryEntry>();

  for (const entry of entries) {
    if (unsafeEntryName(entry.name)) throw new Error(`ZIP path traversal entry rejected: ${entry.name}`);
    if (entry.encrypted) throw new Error("Encrypted archives are not allowed.");
    const name = entry.name.replace(/\\/g, "/");
    if (entry.unixMode !== undefined && (entry.unixMode & 0o170000) === 0o120000) {
      throw new Error(`ZIP symbolic-link entry rejected: ${name}`);
    }
    names.set(name, entry);
    if (/vbaProject\.bin$|(^|\/)macros\//i.test(name)) macroEnabled = true;
    if (name.endsWith("/")) continue;
    if (entry.uncompressedSize > MAX_ENTRY_UNCOMPRESSED) throw new Error(`ZIP entry is too large when expanded: ${name}`);
    compressedBytes += entry.compressedSize;
    uncompressedBytes += entry.uncompressedSize;
    if (uncompressedBytes > MAX_TOTAL_UNCOMPRESSED) throw new Error("ZIP archive expands beyond the allowed size.");
  }

  if (uncompressedBytes > 10 * 1024 * 1024 && uncompressedBytes > Math.max(1, compressedBytes) * MAX_EXPANSION_RATIO) {
    throw new Error("ZIP archive expansion ratio is unsafe (possible zip bomb).");
  }

  const spec = OOXML[extname(filename).toLowerCase()];
  if (spec) {
    const contentTypes = names.get("[Content_Types].xml");
    if (!contentTypes || contentTypes.uncompressedSize > MAX_CONTENT_TYPES_BYTES) {
      throw new Error("OOXML package is missing a valid [Content_Types].xml.");
    }
    if (!names.has(spec.main) || ![...names.keys()].some((name) => name.startsWith(spec.root) && name !== spec.root)) {
      throw new Error(`OOXML package is missing required ${spec.root} structure.`);
    }
    let xml: string;
    try { xml = (await zip.read(contentTypes, MAX_CONTENT_TYPES_BYTES)).toString("utf8"); }
    catch (error) { throw zipError(error); }
    const override = (xml.match(/<Override\b[^>]*>/gi) ?? []).some((tag) => {
      const part = tag.match(/\bPartName\s*=\s*["']([^"']+)["']/i)?.[1];
      const type = tag.match(/\bContentType\s*=\s*["']([^"']+)["']/i)?.[1];
      return part === `/${spec.main}` && type === spec.contentType;
    });
    if (!override) {
      throw new Error("OOXML [Content_Types].xml does not declare the expected main document part.");
    }
  }

  // An Android package is released like a document, so it must be laid out
  // as one, as an OOXML file must: any zip renamed .apk is not.
  const android = ANDROID_PACKAGE[extname(filename).toLowerCase()];
  if (android && !android.every((part) => names.has(part))) {
    throw new Error(`Android package is missing ${android.filter((part) => !names.has(part)).join(" and ")}.`);
  }

  return { macroEnabled, entryCount: entries.length, compressedBytes, uncompressedBytes };
}

/** The entries every Android app (.apk) and app bundle (.aab) holds. */
const ANDROID_PACKAGE: Record<string, readonly string[]> = {
  ".apk": ["AndroidManifest.xml", "classes.dex"],
  ".aab": ["base/manifest/AndroidManifest.xml"],
};
