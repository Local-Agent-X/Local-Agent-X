/**
 * Where an artifact is on disk: the file "Open file location" shows in its
 * folder, for a row of the Artifacts panel and for a picture in a chat.
 *
 * The page never sends a path. It names a file by the address it was served
 * from (/images, /videos, /uploads, /files), which only ever resolves inside
 * the folder that address is served from, or by a row of a chat's own artifact
 * list (routes/artifacts.ts), whose path the tool that made it was given. The
 * desktop app is handed the path resolved here and nothing else.
 */
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { confineToDir } from "../security/layer/index.js";
import { isServedMediaPath, servedMediaFile } from "../server/served-media-path.js";
import { resolveAgentPathIn } from "../workspace/paths.js";

/** The folders an address resolves in. */
export interface ArtifactPlaces { workspace: string; uploads: string }

/** Is this an address of this app that names a file: served media, or a
 *  workspace file's /files/ address? */
export function isServedAddress(ref: string): boolean {
  return isServedMediaPath(ref.split(/[?#]/)[0]) || ref.startsWith("/files/");
}

/** The file a served address names, or null. Any query (a token, a signature)
 *  is dropped: it says who may fetch the file, not which file it is. */
export function servedAddressFile(address: string, places: ArtifactPlaces): string | null {
  const path = address.split(/[?#]/)[0];
  if (isServedMediaPath(path)) return servedMediaFile(path, places.workspace, places.uploads);
  if (!path.startsWith("/files/")) return null;
  let rel: string;
  try { rel = decodeURIComponent(path.slice("/files/".length)); } catch { return null; }
  return rel ? confineToDir(resolve(places.workspace), rel) : null;
}

/** The file an artifact row names, resolved the way the tool that named it
 *  resolved its path (relative to the chat's project folder). A link names none. */
export function artifactFile(item: { type: string; ref: string; folder?: string }, places: ArtifactPlaces): string | null {
  if (item.type === "link") return null;
  if (isServedAddress(item.ref)) return servedAddressFile(item.ref, places);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(item.ref)) return null;
  return resolveAgentPathIn(places.workspace, item.folder, item.ref);
}

/** Is there a file or folder at this path now? */
export async function isOnDisk(path: string | null): Promise<boolean> {
  if (!path) return false;
  try { await stat(path); return true; } catch { return false; }
}
