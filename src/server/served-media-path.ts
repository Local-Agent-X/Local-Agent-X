/**
 * The file a served media address names: /images/<file> and /videos/<file> in
 * the workspace's folders of those names, /uploads/<file> in the uploads folder.
 * The one mapping for the route that serves the file (static-assets.ts) and for
 * showing it in its folder (routes/artifact-location.ts), so the file shown is
 * the file served.
 */
import { resolve } from "node:path";
import { confineToDir } from "../security/layer/index.js";

const SERVED_MEDIA = /^\/(images|videos|uploads)\/(.+)$/;

/** Is this the path of a served media address? */
export function isServedMediaPath(pathname: string): boolean {
  return SERVED_MEDIA.test(pathname);
}

/** The file on disk, or null when the path is not a served media address or
 *  names anything outside its folder (confineToDir: traversal, a link out, a
 *  sensitive file). The name is taken as written, the way the route reads it. */
export function servedMediaFile(pathname: string, workspace: string, uploads: string): string | null {
  const m = SERVED_MEDIA.exec(pathname);
  if (!m) return null;
  return confineToDir(m[1] === "uploads" ? uploads : resolve(workspace, m[1]), m[2]);
}
