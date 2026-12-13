// A big file uploaded in pieces: the phone cannot hold a video in memory as one
// request (a 32 MB video read as base64 ran an Android phone out of memory), so it
// reads and sends about a megabyte at a time over the HTTP tunnel.
//
//   POST /api/upload/parts            {name, size}     → {id}
//   POST /api/upload/parts/<id>       {offset, data}   → {received}   (data: base64)
//   POST /api/upload/parts/<id>/done                   → {file}       (as /api/upload)
//
// A piece is added only at the end of what has arrived, so a piece sent twice (a retry
// after a dropped link) is accepted without being written again, and one that would
// leave a gap is refused with what has arrived. The finished file is checked and
// stored by upload-store.ts, exactly as a whole-file upload is. An upload nobody
// touches for 15 minutes is dropped with its bytes.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { safeParseBody } from "../server-utils.js";
import type { LAXConfig } from "../types.js";
import { refusedUploadType, storeUpload } from "./upload-store.js";

interface PartUpload { name: string; size: number; received: number; path: string; touched: number }

const IDLE_MS = 15 * 60_000;
const uploads = new Map<string, PartUpload>();

function dropIdle(now: number): void {
  for (const [id, u] of uploads) {
    if (now - u.touched < IDLE_MS) continue;
    uploads.delete(id);
    rmSync(u.path, { force: true });
  }
}

type Json = (status: number, data: unknown) => void;

export async function handleUploadPartRoutes(
  method: string,
  url: URL,
  req: IncomingMessage,
  json: Json,
  config: Pick<LAXConfig, "maxUploadBytes">,
  uploadsDir: string,
): Promise<boolean> {
  if (method !== "POST") return false;
  const match = /^\/api\/upload\/parts(?:\/([a-f0-9]{24})(\/done)?)?$/.exec(url.pathname);
  if (!match) return false;
  const now = Date.now();
  dropIdle(now);
  const [, id, done] = match;
  if (!id) return start(req, json, config, uploadsDir, now);
  const upload = uploads.get(id);
  if (!upload) { json(404, { error: "That upload is gone (unused for 15 minutes, or the desktop restarted). Send the file again." }); return true; }
  upload.touched = now;
  if (done) return finish(id, upload, json, uploadsDir);
  return addPart(req, upload, json);
}

async function start(req: IncomingMessage, json: Json, config: Pick<LAXConfig, "maxUploadBytes">, uploadsDir: string, now: number): Promise<boolean> {
  const body = await safeParseBody(req).catch(() => null);
  const name = typeof body?.name === "string" ? body.name : "";
  const size = typeof body?.size === "number" ? body.size : NaN;
  if (!name || !Number.isInteger(size) || size < 1) { json(400, { error: "An upload needs a file name and its size in bytes." }); return true; }
  if (size > config.maxUploadBytes) { json(413, { error: `File too large. Max ${Math.round(config.maxUploadBytes / 1048576)}MB.` }); return true; }
  const refused = refusedUploadType(name);
  if (refused) { json(400, { error: refused }); return true; }
  const dir = join(uploadsDir, ".parts");
  mkdirSync(dir, { recursive: true });
  const id = randomBytes(12).toString("hex");
  uploads.set(id, { name, size, received: 0, path: join(dir, id), touched: now });
  json(200, { id });
  return true;
}

async function addPart(req: IncomingMessage, upload: PartUpload, json: Json): Promise<boolean> {
  const body = await safeParseBody(req).catch(() => null);
  const offset = typeof body?.offset === "number" ? body.offset : NaN;
  const data = typeof body?.data === "string" ? Buffer.from(body.data, "base64") : null;
  if (!data || data.length === 0 || !Number.isInteger(offset)) { json(400, { error: "A piece needs its offset and its bytes in base64." }); return true; }
  if (offset + data.length <= upload.received) { json(200, { received: upload.received }); return true; }
  if (offset !== upload.received || offset + data.length > upload.size) {
    json(409, { error: "That piece does not follow the last one.", received: upload.received });
    return true;
  }
  appendFileSync(upload.path, data);
  upload.received += data.length;
  json(200, { received: upload.received });
  return true;
}

function finish(id: string, upload: PartUpload, json: Json, uploadsDir: string): boolean {
  if (upload.received !== upload.size) {
    json(409, { error: `Only ${upload.received} of ${upload.size} bytes arrived.`, received: upload.received });
    return true;
  }
  uploads.delete(id);
  const data = readFileSync(upload.path);
  rmSync(upload.path, { force: true });
  const stored = storeUpload(uploadsDir, upload.name, data);
  if (!stored.ok) { json(400, { error: stored.error }); return true; }
  json(200, { file: stored.file });
  return true;
}
