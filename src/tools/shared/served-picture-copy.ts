/**
 * A picture at a web address, kept as a copy this app serves.
 *
 * The chat page loads pictures only from this app (its Content-Security-Policy,
 * server/app-serving-policy.ts), so a picture from the web is shown as a copy:
 * fetched here, once, through the hardened egress path (canonicalFetch: SSRF
 * pin, redirect re-checks, the strict allowlist), saved under the workspace's
 * images/cards and served as /images/cards/<file>. A client never contacts the
 * picture's host, and the phone reaches the copy through the paths its tunnel
 * already allows.
 *
 * Only raster pictures (no SVG, which is a document), at most 5 MB, one file
 * per address (named by the address's hash), so a second ask for the same
 * address fetches nothing.
 *
 * Two callers decide WHICH address may be fetched; this module does not:
 * show_card (a tool call, judged like any other) and a reply's own pictures
 * (routes/reply-pictures.ts, only an address that came from outside).
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { getRuntimeConfig } from "../../config.js";
import { canonicalFetch } from "../web-egress.js";
import { leaveBytesAt } from "../../util/leave-bytes.js";
import { bytesAreOfKind, fileIsOfKind } from "./media-kind.js";

const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
const PICTURE_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

/** The folder /images/ serves. */
export function servedImagesDir(): string {
  return resolve(getRuntimeConfig().workspace, "images");
}

/** `v` as an http(s) address, or null. */
export function webAddress(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

/** Asks under way, by address: two for the same picture share one fetch. */
const fetching = new Map<string, Promise<string>>();

/** The served /images path of the copy of the picture at `url`, fetching and
 *  saving it when there is none yet. Throws with the reason there is no copy. */
export function keepWebPicture(url: string, fetchImage: typeof canonicalFetch = canonicalFetch): Promise<string> {
  const under = fetching.get(url);
  if (under) return under;
  const kept = fetchAndKeep(url, fetchImage).finally(() => fetching.delete(url));
  fetching.set(url, kept);
  return kept;
}

const copiesDir = (): string => join(servedImagesDir(), "cards");
const copyName = (url: string): string => createHash("sha256").update(url).digest("hex").slice(0, 24);

/** The served /images path of the copy already kept of the picture at `url`,
 *  or null; a file of that name that is no picture is none. Reads the disk only:
 *  nothing is fetched. */
export function keptWebPicture(url: string): string | null {
  const name = copyName(url);
  const ext = Object.values(PICTURE_EXT).find((e) => fileIsOfKind("image", join(copiesDir(), `${name}.${e}`)));
  return ext === undefined ? null : `/images/cards/${name}.${ext}`;
}

async function fetchAndKeep(url: string, fetchImage: typeof canonicalFetch): Promise<string> {
  const kept = keptWebPicture(url);
  if (kept) return kept;
  const name = copyName(url);
  const dir = copiesDir();
  const res = await fetchImage(url, { headers: { Accept: "image/*" }, timeoutMs: 10_000 });
  if (!res.ok) throw new Error(`the image host answered ${res.status}`);
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const ext = PICTURE_EXT[type];
  if (ext === undefined) throw new Error(`not a picture the chat shows (${type || "no type"})`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_PICTURE_BYTES) throw new Error("the image is over 5 MB");
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_PICTURE_BYTES) throw new Error("the image is over 5 MB");
  // The host's word for what it sent is not taken: the bytes say.
  if (!bytesAreOfKind("image", bytes)) throw new Error("not a picture the chat shows (its contents are something else)");
  mkdirSync(dir, { recursive: true });
  leaveBytesAt(join(dir, `${name}.${ext}`), bytes);
  return `/images/cards/${name}.${ext}`;
}
