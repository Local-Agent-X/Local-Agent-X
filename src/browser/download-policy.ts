/**
 * The verdict on an agent-initiated browser download: what the bytes are,
 * and whether the file is released to workspace/downloads, held behind an
 * approval card, or rejected outright.
 *
 * The shape of the policy (owner ruling 2026-10-02: a gate is an approval
 * card, not a hard block, when the risk is "not sure"):
 *
 *   rejected     an executable by signature or by name (what the OS runs, or
 *                acts on, when the user opens it from the downloads folder),
 *                a malformed or unsafe archive, a macro extension on a file
 *                that is not an archive.
 *   quarantined  everything the inspector cannot vouch for: archives, active
 *                markup, script source, macro documents, bytes with no
 *                recognised signature, ZIPs too large for in-memory inspection, a name whose extension promises a
 *                signature the bytes do not carry.
 *   released     text, images, PDFs and valid Office packages under a
 *                matching name.
 *
 * The declared Content-Type is recorded for the approval card and never
 * decides a verdict: the party that picks the bytes also picks the header,
 * so agreement between them is not a security signal, and honest servers
 * mislabel constantly (text/json, application/x-pdf, attachment/json).
 */
import { extname } from "node:path";
import type { ZipInspection } from "./download-zip.js";

export type DownloadStatus = "released" | "quarantined" | "rejected" | "failed";
export interface DownloadVerdict { status: DownloadStatus; reason: string }

/** Bytes of the file the signature and text checks look at. */
export const DETECT_HEAD_BYTES = 4096;

/**
 * Names the OS executes, or acts on, when opened from a folder. A file here
 * is rejected whatever its bytes: `.scf`, `.lnk` and `.url` fetch a remote
 * icon the moment Explorer lists the folder, so they never get to sit there.
 */
const EXECUTABLE_EXTENSIONS = new Set([
  ".exe", ".msi", ".msp", ".dll", ".com", ".scr", ".pif", ".cpl", ".msc", ".application", ".appref-ms", ".gadget",
  ".bat", ".cmd", ".ps1", ".psm1", ".sh", ".js", ".jse", ".vbs", ".vbe", ".wsf", ".wsh", ".hta", ".jar",
  ".lnk", ".url", ".scf", ".reg",
]);

/**
 * Interpreted source the user may well have asked for (a script from a
 * repository) and that an installed interpreter runs on double-click: not
 * sure, so an approval card rather than a rejection.
 */
const SCRIPT_SOURCE_EXTENSIONS = new Set([".py", ".pyw", ".rb", ".pl", ".php", ".lua"]);

/** Markup a browser executes when opened locally, script or not. */
const ACTIVE_MARKUP_EXTENSIONS = new Set([".html", ".htm", ".xhtml", ".svg", ".mht", ".mhtml"]);

const MACRO_EXTENSIONS = new Set([".docm", ".xlsm", ".pptm", ".xlam"]);
const OPENDOCUMENT_EXTENSIONS = new Set([".odt", ".ods", ".odp"]);

/** The names each signature family is released under; any other name is held for approval. */
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".jfif"]);
// An Android app (.apk) or app bundle (.aab) is a zip. It runs only once
// installed on a phone, which is its own step (the android tool's
// install_apk), never on this machine. Without these a phone build could
// not be downloaded at all: its zip bytes under an .apk name read as a
// disguised file (2026-11-26). download-zip.ts checks it is laid out as one.
const ANDROID_EXTENSIONS = new Set([".apk", ".aab"]);
const ARCHIVE_EXTENSIONS = new Set([".zip", ".docx", ".xlsx", ".pptx", ...MACRO_EXTENSIONS, ...OPENDOCUMENT_EXTENSIONS, ...ANDROID_EXTENSIONS]);
const FAMILY_EXTENSIONS: Record<string, Set<string>> = { pdf: new Set([".pdf"]), image: IMAGE_EXTENSIONS, zip: ARCHIVE_EXTENSIONS };
const IMAGE_TYPES = new Set(["png", "jpeg", "gif", "webp"]);

/** The signature family an extension promises, if it promises one. */
function promisedFamily(ext: string): string | undefined {
  return Object.keys(FAMILY_EXTENSIONS).find((family) => FAMILY_EXTENSIONS[family].has(ext));
}

function isUtf8Text(head: Buffer): boolean {
  if (head.includes(0)) return false;
  try {
    // `stream: true` tolerates a multi-byte character cut by the head boundary.
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** A C0 control byte that no text encoding uses for whitespace. */
function isControlByte(byte: number): boolean {
  return (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c && byte !== 0x1b) || byte === 0x7f;
}

/** UTF-16 without a BOM: in text from a Latin script every other byte is zero. */
function isUtf16Text(head: Buffer): boolean {
  if (head.length < 4) return false;
  const pairs = Math.floor(head.length / 2);
  let zeroHigh = 0;
  let zeroLow = 0;
  let controlAsciiLE = 0;
  let controlAsciiBE = 0;
  for (let i = 0; i < pairs; i++) {
    const low = head[i * 2];
    const high = head[i * 2 + 1];
    if (high === 0) zeroHigh++;
    if (low === 0) zeroLow++;
    if (high === 0 && isControlByte(low)) controlAsciiLE++;
    if (low === 0 && isControlByte(high)) controlAsciiBE++;
  }
  if (zeroHigh >= pairs * 0.9 && zeroLow === 0) return controlAsciiLE === 0;
  if (zeroLow >= pairs * 0.9 && zeroHigh === 0) return controlAsciiBE === 0;
  return false;
}

/** Latin-1 / Windows-1252 and friends: single-byte, no control characters. */
function isSingleByteText(head: Buffer): boolean {
  for (const byte of head) if (byte === 0 || isControlByte(byte)) return false;
  return true;
}

function isText(head: Buffer): boolean {
  if (head.length === 0) return true;
  if (head.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])) || head.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) return true;
  return isUtf8Text(head) || isUtf16Text(head) || isSingleByteText(head);
}

/**
 * What the bytes are, from the file's head. Executables and archives are
 * what the policy must not miss, so their signatures come first; "text" is
 * UTF-8, UTF-16 or a single-byte encoding with no control characters;
 * "binary" is anything else, which the policy holds for approval.
 */
export function detectType(head: Buffer): string {
  if (head.subarray(0, 2).equals(Buffer.from("MZ")) || head.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return "executable";
  if (head.length >= 4 && [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(head.readUInt32BE(0))) return "executable";
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return "zip";
  if (head.subarray(0, 5).toString() === "%PDF-") return "pdf";
  if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "jpeg";
  if (/^GIF8[79]a/.test(head.subarray(0, 6).toString("ascii"))) return "gif";
  if (head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  const text = head.toString("utf8").trimStart().toLowerCase();
  if (text.startsWith("<!doctype html") || text.startsWith("<html")) return "html";
  return isText(head) ? "text" : "binary";
}

/**
 * Markup (any name) that carries script: the one text class a reader
 * executes. The nulls are dropped so UTF-16 markup reads like UTF-8.
 */
function carriesScript(head: Buffer): boolean {
  const text = head.toString("latin1").replace(/\u0000/g, "");
  return text.trimStart().startsWith("<") && /<script[\s>]|javascript:/i.test(text);
}

const APPROVAL = "requires explicit approval before release.";

function archiveVerdict(ext: string, zip: ZipInspection | null, zipError?: string): DownloadVerdict {
  if (zipError) return { status: "rejected", reason: zipError };
  if (!zip) return { status: "quarantined", reason: `Archives too large for automatic inspection ${APPROVAL}` };
  if (zip.macroEnabled || MACRO_EXTENSIONS.has(ext)) return { status: "quarantined", reason: `Macro-enabled documents ${APPROVAL}` };
  if (OPENDOCUMENT_EXTENSIONS.has(ext)) return { status: "quarantined", reason: `OpenDocument archives ${APPROVAL}` };
  if ([".docx", ".xlsx", ".pptx"].includes(ext)) return { status: "released", reason: "Passed filename, size and Office package structure checks." };
  if (ANDROID_EXTENSIONS.has(ext)) return { status: "released", reason: "Passed filename, size and Android package structure checks." };
  return { status: "quarantined", reason: `Archive downloads ${APPROVAL}` };
}

/**
 * The verdict for one download. `detected` is `detectType()` of the head,
 * `zip` the archive inspection when the bytes are a zip, `zipError` why that
 * inspection refused the archive.
 */
export function downloadVerdict(filename: string, head: Buffer, detected: string, zip: ZipInspection | null, zipError?: string): DownloadVerdict {
  const ext = extname(filename).toLowerCase();
  if (detected === "executable" || EXECUTABLE_EXTENSIONS.has(ext)) {
    return { status: "rejected", reason: "Executable or script downloads are blocked." };
  }
  if (MACRO_EXTENSIONS.has(ext) && detected !== "zip") {
    return { status: "rejected", reason: "Macro-document extension does not match the file signature." };
  }
  if (detected === "zip") return archiveVerdict(ext, zip, zipError);
  if (detected === "html" || ACTIVE_MARKUP_EXTENSIONS.has(ext)) {
    return { status: "quarantined", reason: `Active HTML or script content ${APPROVAL}` };
  }
  if (SCRIPT_SOURCE_EXTENSIONS.has(ext)) {
    return { status: "quarantined", reason: `Script source ${APPROVAL}` };
  }
  const family = IMAGE_TYPES.has(detected) ? "image" : detected;
  const promised = promisedFamily(ext);
  const mismatch = { status: "quarantined" as const, reason: `File extension does not match detected ${detected} content; release ${APPROVAL}` };
  if (promised && promised !== family) return mismatch;
  if (detected === "binary") {
    return { status: "quarantined", reason: `Unrecognised binary content ${APPROVAL}` };
  }
  if (detected === "text" && carriesScript(head)) {
    return { status: "quarantined", reason: `Active HTML or script content ${APPROVAL}` };
  }
  if (FAMILY_EXTENSIONS[family] && !FAMILY_EXTENSIONS[family].has(ext)) return mismatch;
  return { status: "released", reason: "Passed filename and signature checks." };
}
