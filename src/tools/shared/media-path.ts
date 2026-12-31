/**
 * Path resolution for the media tools.
 *
 * send_image/send_video/send_file and the perception tools get a
 * model-supplied path that often names a file in ~/.lax/uploads (a screenshot,
 * or an incoming bridge photo/video/voice note) rather than the
 * workspace-anchored tree resolveAgentPath assumes — so a bare
 * "screen-123.jpg" resolved to the wrong folder and the call failed. Try the
 * standard resolution first; if the file isn't there, fall back to uploads by
 * basename. openValidatedRead still re-validates whichever path we return.
 *
 * The pre-dispatch gate judged resolveAgentPath(p, sessionId) — the same
 * resolver, with the same session, so a session anchored to a work root opens
 * the path that was gated. The uploads fallback is a path the gate never saw,
 * so it is judged here by the same file-access decision before it is returned.
 *
 * None of these tools opens a file on another computer (security/layer/
 * other-computer.ts, which refuses the call before any check looks at the disk).
 */

import { existsSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { resolveAgentPath } from "../../workspace/paths.js";
import { getLaxDir } from "../../lax-data-dir.js";
import { workspaceRoot } from "../../config.js";
import { evaluateFileAccess, loadFileAccessMode } from "../../security/layer/index.js";
import { notOnThisComputer, onAnotherComputer } from "../../security/layer/other-computer.js";
import type { PathArgSpec } from "../../tool-policy/tool-policies.types.js";

export function resolveMediaPath(p: string, sessionId?: string): string {
  const resolved = resolveAgentPath(p, sessionId);
  if (onAnotherComputer(resolved, workspaceRoot(), sessionId)) throw new Error(notOnThisComputer(p));
  if (existsSync(resolved)) return resolved;
  const inUploads = join(getLaxDir(), "uploads", basename(p));
  if (!existsSync(inUploads)) return resolved;
  const verdict = evaluateFileAccess(workspaceRoot(), loadFileAccessMode(), () => false, "read", inUploads, sessionId);
  if (!verdict.allowed) throw new Error(`${p} is ${inUploads}, which the file-access gate refused: ${verdict.reason}`);
  return inUploads;
}

/** Resolve a model/user-supplied image reference to an absolute LOCAL file
 *  path, or null for external URLs / unknown shapes. Accepts a direct
 *  path (resolved with the calling session, as the file-access gate resolved
 *  it), the chat tool-result URL (/images/foo.png), the upload
 *  URL (/uploads/foo.png), the workspace-relative paths Grok sometimes echoes
 *  (workspace/images|uploads/foo.png), and a bare image filename it
 *  hallucinates — checking workspace/images first, then uploads. xAI's
 *  backend can't reach 127.0.0.1 loopback URLs, so callers inline locals as
 *  base64 via imageFileToDataUrl (image-tools/shared.ts). */
export function resolveLocalImagePath(u: string, sessionId: string | undefined): string | null {
  const s = (u || "").trim();
  if (!s) return null;
  try {
    const direct = resolveAgentPath(s, sessionId);
    if (onAnotherComputer(direct, workspaceRoot(), sessionId)) return null;
    if (existsSync(direct) && statSync(direct).isFile()) return direct;
  } catch { /* not a direct path */ }
  const m =
    s.match(/(?:^\/images\/|^workspace\/images\/)([A-Za-z0-9._-]+)/) ||
    s.match(/(?:^\/uploads\/|^workspace\/uploads\/)([A-Za-z0-9._-]+)/) ||
    s.match(/^([A-Za-z0-9._-]+\.(?:png|jpe?g|webp))$/i);
  if (m) {
    const fname = m[1];
    const fromImages = join(workspaceRoot(), "images", fname);
    if (existsSync(fromImages)) return fromImages;
    const fromUploads = join(getLaxDir(), "uploads", fname);
    if (existsSync(fromUploads)) return fromUploads;
  }
  return null;
}

/** The file a tool opens for `raw`, the path a call gives it in the argument
 *  `spec` describes: the one answer, by the tool's own resolver, for a check
 *  that must look at the file the tool will open. Null for a picture that is an
 *  address, which opens no file here. */
export function fileOpened(spec: Pick<PathArgSpec, "opens">, raw: string, sessionId: string | undefined): string | null {
  if (spec.opens === "image") {
    const local = resolveLocalImagePath(raw, sessionId);
    if (local || /^\s*(https?:|data:)/i.test(raw)) return local;
  }
  if (spec.opens === "media") {
    try { return resolveMediaPath(raw, sessionId); } catch { /* refused: the tool opens nothing */ }
  }
  return resolveAgentPath(raw, sessionId);
}
