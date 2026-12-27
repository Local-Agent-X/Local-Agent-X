import type { Download, Page, Response } from "playwright";
import { createReadStream, createWriteStream, mkdirSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, extname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getRuntimeConfig } from "../config.js";
import { createLogger } from "../logger.js";
import { getBrowserInspectionDir, getBrowserNativeDownloadDir } from "./download-paths.js";
import { pathIsWithin } from "../security/layer/path-within.js";
import { forgetOutsideFile, recordOutsideFile } from "../tool-execution/outside-files.js";
import { publishVerifiedDownload } from "./download-integrity.js";
import { inspectZipFile, type ZipInspection } from "./download-zip.js";
import { DETECT_HEAD_BYTES, detectType, downloadVerdict, type DownloadStatus } from "./download-policy.js";

const browserLogger = createLogger("browser.downloads");
// ZIP inspection reads the entire archive into memory.

export type { DownloadStatus };
export interface DownloadRecord {
  id: string;
  sessionId: string;
  sourceUrl: string;
  pageUrl: string;
  filename: string;
  size: number;
  digest: string;
  contentType: string;
  detectedType: string;
  status: DownloadStatus;
  reason: string;
  ts: number;
  releasePath?: string;
  quarantinePath?: string;
  metadataPath?: string;
}

interface InspectInput {
  sessionId: string;
  sourceUrl: string;
  pageUrl: string;
  suggestedFilename: string;
  contentType?: string;
  stream: Readable;
  quarantineDir?: string;
  releaseDir?: string;
}

const records: DownloadRecord[] = [];
const installedPages = new WeakSet<Page>();

function privateUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return raw.startsWith("blob:") ? "blob:[redacted]" : "[unavailable]";
  }
}

function sourceOrigin(raw: string): string {
  try { return new URL(raw).origin; } catch { return "[unavailable]"; }
}

function recordFailure(sessionId: string, sourceUrl: string, pageUrl: string, suggestedFilename: string, reason: string): DownloadRecord {
  const record: DownloadRecord = {
    id: `dl-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
    sessionId,
    sourceUrl: privateUrl(sourceUrl),
    pageUrl: privateUrl(pageUrl),
    filename: safeDownloadFilename(suggestedFilename),
    size: 0,
    digest: "",
    contentType: "",
    detectedType: "unknown",
    status: "failed",
    reason,
    ts: Date.now(),
  };
  records.push(record);
  if (records.length > 50) records.shift();
  return record;
}

export function safeDownloadFilename(suggested: string): string {
  const original = basename(suggested);
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.: ]|$)/i.test(original);
  let safe = original.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "");
  if (!safe || safe === "." || safe === "..") safe = "download.bin";
  if (reserved || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safe)) safe = `_${safe}`;
  if (safe.length > 120) {
    const ext = extname(safe).slice(0, 20);
    safe = `${safe.slice(0, 120 - ext.length)}${ext}`;
  }
  return safe;
}

export async function inspectBrowserDownload(input: InspectInput): Promise<DownloadRecord> {
  const filename = safeDownloadFilename(input.suggestedFilename);
  const quarantineDir = resolve(input.quarantineDir ?? getBrowserInspectionDir());
  const releaseDir = resolve(input.releaseDir ?? join(getRuntimeConfig().workspace, "downloads"));
  mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
  const id = `dl-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const quarantinePath = join(quarantineDir, `${id}.quarantine`);
  const metadataPath = join(quarantineDir, `${id}.json`);
  const out = createWriteStream(quarantinePath, { flags: "wx", mode: 0o600 });
  let size = 0;
  let head = Buffer.alloc(0);
  const hash = createHash("sha256");
  try {
    await pipeline(input.stream, async function* (source) {
      for await (const raw of source) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        size += chunk.length;
        if (head.length < DETECT_HEAD_BYTES) {
          head = Buffer.concat([head, chunk.subarray(0, DETECT_HEAD_BYTES - head.length)]);
        }
        hash.update(chunk);
        yield chunk;
      }
    }, out);
    const detectedType = detectType(head);
    let zip: ZipInspection | null = null;
    let zipError: string | undefined;
    // Read from disk entry by entry (zip-directory.ts), so a ZIP of any size
    // is inspected: none waits for approval unchecked.
    if (detectedType === "zip") {
      try { zip = await inspectZipFile(quarantinePath, filename); }
      catch (error) { zipError = (error as Error).message; }
    }
    const verdict = downloadVerdict(filename, head, detectedType, zip, zipError);
    const record: DownloadRecord = {
      id, sessionId: input.sessionId, sourceUrl: privateUrl(input.sourceUrl), pageUrl: privateUrl(input.pageUrl),
      filename, size, digest: hash.digest("hex"), contentType: (input.contentType ?? "").split(";", 1)[0], detectedType,
      status: verdict.status, reason: verdict.reason, ts: Date.now(), quarantinePath, metadataPath,
    };
    await writeFile(metadataPath, JSON.stringify({ ...record, quarantinePath: "retained" }, null, 2), { mode: 0o600 });
    if (verdict.status === "rejected") {
      await rm(quarantinePath, { force: true });
      delete record.quarantinePath;
    } else if (verdict.status === "released") {
      mkdirSync(releaseDir, { recursive: true, mode: 0o700 });
      record.releasePath = await publishVerifiedDownload(quarantinePath, releaseDir, filename, record);
      // No tool result names this file: the page's download finishes on its own.
      recordOutsideFile(record.releasePath, record.sourceUrl);
      delete record.quarantinePath;
    }
    await writeFile(metadataPath, JSON.stringify({ ...record, quarantinePath: record.quarantinePath ? "retained" : undefined }, null, 2), { mode: 0o600 });
    records.push(record);
    if (records.length > 50) records.shift();
    return record;
  } catch (error) {
    await rm(quarantinePath, { force: true });
    await rm(metadataPath, { force: true });
    throw error;
  }
}

// ── In-app (Electron) download ingest ─────────
// The desktop's per-partition will-download handler (desktop/src/
// browser-partition.ts) saves every AGENT-attributed download to
// <LAX_DIR>/quarantine/<id>.part (a positively USER-attributed download is
// the user's own browsing and lands in ~/Downloads, never reaching this seam)
// and pushes terminal entries over the bridge (browser-downloads-bridge.ts →
// bridge-perception.handleBrowserDownloadEvent → here). This seam runs the
// SAME inspection pipeline (inspectBrowserDownload: sha256 + magic
// detection + policy + quarantine/release) over those bytes, producing a
// normal DownloadRecord so formatRecentDownloads / approval / release work
// identically for both backends — one policy implementation, never two.
export interface InAppDownloadEntry {
  id: string;
  url: string;
  pageUrl: string;
  filename: string;
  mime: string;
  bytes: number;
  state: string;
  savePath: string;
}

// Idempotency law: an entry ingested once is never double-recorded. Dedupe is
// SERVER-side (not a desktop-only flag) because the desktop's outbox is
// at-least-once — a resend after a send the desktop couldn't confirm must be
// dropped HERE. The id is claimed before any async work so a concurrent
// re-push during hashing can't double-record either.
const ingestedInAppIds = new Set<string>();

export async function ingestInAppDownload(
  sessionId: string,
  entry: InAppDownloadEntry,
  dirs?: { quarantineDir?: string; releaseDir?: string },
): Promise<DownloadRecord | null> {
  if (ingestedInAppIds.has(entry.id)) return null;
  ingestedInAppIds.add(entry.id);
  try {
    if (entry.state !== "completed") {
      return recordFailure(sessionId, entry.url, entry.pageUrl, entry.filename,
        `Browser reported the download ${entry.state}; partial bytes were removed.`);
    }
    const record = await inspectBrowserDownload({
      sessionId, sourceUrl: entry.url, pageUrl: entry.pageUrl,
      suggestedFilename: entry.filename, contentType: entry.mime,
      stream: createReadStream(entry.savePath), ...dirs,
    });
    browserLogger.info(`[downloads] ${record.status} ${record.filename} from ${sourceOrigin(entry.url)} (in-app)`);
    return record;
  } catch (error) {
    browserLogger.warn(`[downloads] in-app ingest failed from ${sourceOrigin(entry.url)}: ${(error as Error).message}`);
    return recordFailure(sessionId, entry.url, entry.pageUrl, entry.filename,
      `Download failed and partial bytes were removed: ${(error as Error).message}`);
  } finally {
    // The desktop .part is consumed either way: released/quarantined bytes now
    // live in the server's own dirs; failed/rejected partials must not linger.
    await rm(entry.savePath, { force: true }).catch(() => { /* already gone */ });
  }
}

export function getRecentDownloads(sessionId?: string, limit = 5): DownloadRecord[] {
  return records.filter((record) => !sessionId || record.sessionId === sessionId).slice(-limit).map((record) => ({ ...record }));
}

export function formatRecentDownloads(sessionId: string): string {
  const recent = getRecentDownloads(sessionId);
  if (!recent.length) return "No browser downloads recorded for this session.";
  return recent.map((r) => `[${r.id}] ${r.status.toUpperCase()}: ${r.filename} (${r.size} bytes, ${r.detectedType})\n${r.reason}${r.releasePath ? `\nReleased to: ${r.releasePath}` : ""}`).join("\n\n");
}

export interface DownloadApprovalBinding {
  download_id: string;
  digest: string;
  size: number;
  filename: string;
  content_type: string;
  detected_type: string;
}

export function getDownloadApprovalBinding(sessionId: string, id: string): DownloadApprovalBinding {
  const record = records.find((item) => item.id === id && item.sessionId === sessionId);
  if (!record || record.status !== "quarantined" || !record.quarantinePath) throw new Error("Quarantined download not found in this browser session.");
  return {
    download_id: id, digest: record.digest, size: record.size, filename: record.filename,
    content_type: record.contentType, detected_type: record.detectedType,
  };
}

export async function releaseQuarantinedDownload(sessionId: string, id: string, approved: DownloadApprovalBinding, releaseDirOverride?: string): Promise<DownloadRecord & { releasePath: string }> {
  const record = records.find((item) => item.id === id && item.sessionId === sessionId);
  if (!record) throw new Error("Download not found in this browser session.");
  if (record.status !== "quarantined" || !record.quarantinePath) throw new Error(`Download is ${record.status} and cannot be released.`);
  const current = getDownloadApprovalBinding(sessionId, id);
  if (JSON.stringify(current) !== JSON.stringify(approved)) throw new Error("Approved download metadata no longer matches the quarantined file.");
  const releaseDir = resolve(releaseDirOverride ?? join(getRuntimeConfig().workspace, "downloads"));
  mkdirSync(releaseDir, { recursive: true, mode: 0o700 });
  try {
    const releasePath = await publishVerifiedDownload(record.quarantinePath, releaseDir, record.filename, approved);
    // Before the steps below, which can fail with the file already in place.
    recordOutsideFile(releasePath, record.sourceUrl);
    record.releasePath = releasePath;
    record.status = "released";
    record.reason = "Released after explicit user approval bound to the inspected digest and metadata.";
    delete record.quarantinePath;
    if (record.metadataPath) await writeFile(record.metadataPath, JSON.stringify(record, null, 2), { mode: 0o600 });
    return { ...record, releasePath };
  } catch (error) {
    record.status = "rejected";
    record.reason = `Release rejected: ${(error as Error).message}`;
    if (record.quarantinePath) await rm(record.quarantinePath, { force: true });
    delete record.quarantinePath;
    if (record.metadataPath) await writeFile(record.metadataPath, JSON.stringify(record, null, 2), { mode: 0o600 });
    throw error;
  }
}

export interface ReleasedDownload {
  message: string;
  path: string;
}

/** A release as both backends report it. */
export function releasedDownload(record: DownloadRecord & { releasePath: string }): ReleasedDownload {
  return { message: `RELEASED: ${record.filename} (${record.size} bytes)\nReleased to: ${record.releasePath}`, path: record.releasePath };
}

async function responseContentType(response: Response, map: Map<string, string>): Promise<void> {
  try {
    const headers = await response.allHeaders();
    const type = headers["content-type"];
    if (type) map.set(response.url(), type);
    if (map.size > 100) map.delete(map.keys().next().value!);
  } catch { /* response may disappear during navigation */ }
}

export function installDownloadHandler(page: Page, sessionId = "default"): void {
  if (installedPages.has(page)) return;
  installedPages.add(page);
  const contentTypes = new Map<string, string>();
  page.on("response", (response) => { void responseContentType(response, contentTypes); });
  page.on("download", async (download: Download) => {
    const sourceUrl = download.url();
    const pageUrl = page.url();
    const suggestedFilename = download.suggestedFilename();
    try {
      const stream = await download.createReadStream();
      if (!stream) throw new Error((await download.failure()) || "Download stream was unavailable.");
      const record = await inspectBrowserDownload({
        sessionId, sourceUrl, pageUrl, suggestedFilename,
        contentType: contentTypes.get(sourceUrl), stream,
      });
      const failure = await download.failure();
      if (failure) {
        if (record.releasePath) {
          await rm(record.releasePath, { force: true });
          forgetOutsideFile(record.releasePath);
        }
        if (record.quarantinePath) await rm(record.quarantinePath, { force: true });
        delete record.releasePath;
        delete record.quarantinePath;
        record.status = "failed";
        record.reason = "Browser reported an incomplete download; partial bytes were removed.";
        if (record.metadataPath) await writeFile(record.metadataPath, JSON.stringify(record, null, 2), { mode: 0o600 });
      }
      browserLogger.info(`[downloads] ${record.status} ${record.filename} from ${sourceOrigin(sourceUrl)}`);
    } catch (error) {
      await download.cancel().catch(() => { /* delete below owns final cleanup */ });
      recordFailure(sessionId, sourceUrl, pageUrl, suggestedFilename, `Download failed and partial bytes were removed: ${(error as Error).message}`);
      browserLogger.warn(`[downloads] failed from ${sourceOrigin(sourceUrl)}: ${(error as Error).message}`);
    } finally {
      const nativePath = await download.path().catch(() => null);
      await download.delete().catch(() => { /* explicit path removal below is the fallback */ });
      if (nativePath && pathIsWithin(getBrowserNativeDownloadDir(), resolve(nativePath))) await rm(nativePath, { force: true });
    }
  });
}
