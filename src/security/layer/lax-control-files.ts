/**
 * Classification of the app's OWN special files under a `.lax` data dir.
 *
 * Three kinds live here because they answer the same question — "is this path
 * one of Local Agent X's own files, as opposed to the user's content?":
 *
 *   isAppAtRestSecretUnderLax — at-rest key/seed material. Blocked for READ
 *                               and write; it is credential material.
 *   isLaxControlFile          — the security switches. READABLE, but never
 *                               writable; they define what the agent may do.
 *   laxApprovalGatedFile      — everything else the app keeps there and reads
 *                               back. Writable only with the user's yes
 *                               (tool-execution/control-file-gate.ts), except
 *                               the agent's own working data.
 *
 * The first two are enforced by the file-access gate (file-access.ts). Which
 * location is which is the one table in lax-data-catalog.ts.
 *
 * ── The security switches ──
 *
 * NOT secrets, and deliberately still READABLE: knowing your own configuration
 * is benign, and the agent legitimately reads settings to resolve its provider,
 * model, and workspace. WRITING one is privilege escalation, because these
 * files ARE the user's leash: the protected settings and their runtime mirror,
 * the tool rule table, egress and its allowlist, the autonomy profile, the
 * consent to an unconfined shell, the server cage's boot marker (two failed
 * attempts and the next boot runs uncaged), the API tokens and their roles,
 * the exfil patterns the user approved once, the missions with the autonomy
 * profile each runs under unattended, and the repository sync pushes memory
 * and chats to.
 *
 * Every INTENDED mutation path is gated: the `setting` tool requires explicit
 * user approval (tool-execution/protected-setting-gate.ts), POST /api/settings
 * requires a real operator token (routes/settings/preferences.ts), the agent
 * RBAC role is denied /api/security, /api/tool-policy and /api/sync
 * (rbac-agent-denials.ts), and the mission tools refuse to grant a profile
 * (cron/job-authority.ts). A raw file write walks past all of them at once,
 * which is what makes this block load-bearing rather than redundant with them.
 * The app writes these files itself (egress-policy-state.ts, profile-store.ts,
 * sandbox/index.ts, server-confine.ts, rbac.ts, trust-ledger.ts,
 * cron-service.ts, sync/index.ts) without the file tools. A sync pull writes
 * none of them but the missions, and a pulled mission keeps only the profile
 * this computer granted it (sync/pull-files/pull-misc.ts), so the block costs
 * no legitimate path.
 *
 * Enforced in file-access.ts ABOVE the mode branches, so "unrestricted" file
 * access does not mean "may rewrite my own permissions".
 */

import { join, relative, resolve } from "node:path";
import { isAppAtRestSecretBasename, isContainerSecretsMountPath, isProjectedSecretsRelPath, PROJECTION_SECRETS_DIRNAME } from "../secrets/known-secrets.js";
import { workspaceRoot } from "../../config.js";
import { getLaxDir } from "../../lax-data-dir.js";
import { LAX_DATA_CATALOG, UNLISTED_LAX_NOTE, laxDataEntry } from "./lax-data-catalog.js";
import { onDiskPath } from "./on-disk-name.js";
import { pathIsWithin } from "./path-within.js";

/** True when every path segment before the basename contains a `.lax` dir. */
function underLaxDir(segs: string[]): boolean {
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i]?.toLowerCase() === ".lax") return true;
  }
  return false;
}

/**
 * The app's OWN at-rest secret/key/seed files under a `.lax` data dir.
 *
 * Derived from the ONE canonical enumeration (security/known-secrets.ts) so this
 * read gate / write block can never drift from the read-taint classifier or the
 * attachment denylist. Scoped to a `.lax` dir segment so a user file that happens
 * to be named e.g. `auth.json` outside the data dir isn't caught by THIS rule
 * (auth.json/master.* still match the cross-location SENSITIVE_PATTERNS in
 * file-access.ts where they already did) — the coverage this adds is
 * `audit-key` / `audit-key.enc` / `secrets.salt` under the app's data dir.
 */
export function isAppAtRestSecretUnderLax(p: string): boolean {
  const segs = p.split(/[\\/]/).filter(Boolean);
  if (segs.length < 2) return false;
  // A worker's projected credentials: the whole directory is secret material,
  // under the data dir (`cr/<op>/secrets/`) or at the container's mount.
  // Asked of every path a search walks, so the disk is asked where the data dir is
  // only for a path with such a directory in it.
  const below = segs.some((s) => s.toLowerCase() === PROJECTION_SECRETS_DIRNAME) ? belowDataDir(p) : null;
  if (below && isProjectedSecretsRelPath(below)) return true;
  if (isContainerSecretsMountPath(segs)) return true;
  const base = segs[segs.length - 1];
  if (base === undefined || !isAppAtRestSecretBasename(base)) return false;
  return underLaxDir(segs) || belowConfiguredDataDir(p) !== null;
}

/**
 * `p`'s segments below the data dir, lowercased (Windows and macOS answer to
 * any casing), or null when `p` is not inside one. The data dir is the one
 * LAX_DATA_DIR configures, whatever its name, or one known by its `.lax`
 * name, the outermost one, so a `.lax` folder inside the workspace is the
 * workspace's.
 */
function belowDataDir(p: string): string[] | null {
  return belowConfiguredDataDir(p) ?? belowLaxNamedDir(p);
}

function belowLaxNamedDir(p: string): string[] | null {
  const segs = p.split(/[\\/]/).filter(Boolean).map((s) => s.toLowerCase());
  const at = segs.indexOf(".lax");
  return at >= 0 && at < segs.length - 1 ? segs.slice(at + 1) : null;
}

/** `p`'s segments below the data dir LAX_DATA_DIR configures, lowercased, or
 *  null. A container or test deployment may name it anything, and its control
 *  files are the same switches as in a `.lax` folder. The setting may itself be
 *  a short name or a link, while a path judged by its name on disk is neither,
 *  so the data dir is compared by both of its own names. */
function belowConfiguredDataDir(p: string): string[] | null {
  const split = (x: string) => resolve(x).split(/[\\/]/).filter(Boolean).map((s) => s.toLowerCase());
  const segs = split(p);
  for (const name of spellings(getLaxDir())) {
    const dir = split(name);
    if (segs.length > dir.length && dir.every((s, i) => segs[i] === s)) return segs.slice(dir.length);
  }
  return null;
}

/**
 * Whether `p` is the app's data dir or anything in it, by the spelling given or
 * by the name it has on disk. For whoever hands files to someone other than the
 * agent: the agent may read much of what is there, but it is the app's own
 * (config.json holds its access token). A workspace kept inside the data dir is
 * in it too; isAppPrivateData is the question that leaves the workspace out.
 */
export function isInLaxDataDir(p: string): boolean {
  const dataDir = onDiskPath(getLaxDir());
  return spellings(p).some((s) => pathIsWithin(dataDir, s) || belowDataDir(s) !== null);
}

/**
 * Whether the file `p` reaches is the app's own data rather than the user's work:
 * in the data dir, and not in a workspace kept inside it. A workspace that is the
 * data dir, or a folder around it, makes nothing in the data dir the user's.
 */
export function isAppPrivateData(p: string): boolean {
  if (!isInLaxDataDir(p)) return false;
  const real = onDiskPath(p);
  const workspace = onDiskPath(workspaceRoot());
  if (!pathIsWithin(workspace, real)) return true;
  const dataDir = onDiskPath(getLaxDir());
  return pathIsWithin(workspace, dataDir) && pathIsWithin(dataDir, real);
}

/**
 * Whether serving `p` out of the folder `root` would hand over the app's own
 * data. Not when `root` is one of the data dir's folders (uploads, brands, mission
 * reports): whoever serves it chose it by its own name. A link to such a folder is
 * no such choice (an app folder that leads to the saved chats), nor is a folder
 * that holds the data dir itself. Only the configured data dir counts here: a
 * project may keep a `.lax` folder of its own.
 */
export function leaksAppData(root: string, p: string): boolean {
  if (!pathIsWithin(onDiskPath(getLaxDir()), onDiskPath(p))) return false;
  return !isDataDirFolder(root) && isAppPrivateData(p);
}

/** Whether `folder` is a folder below the data dir, reached through no link on the way down from it. */
function isDataDirFolder(folder: string): boolean {
  const onDisk = onDiskPath(getLaxDir());
  return spellings(getLaxDir()).some((dataDir) => {
    const below = relative(dataDir, resolve(folder));
    return below !== "" && pathIsWithin(dataDir, resolve(folder)) && relative(join(onDisk, below), onDiskPath(folder)) === "";
  });
}

/** Each spelling a classifier must judge `p` by: the file a write reaches
 *  first, so a card names it, then the spelling as given. */
function spellings(p: string): string[] {
  const onDisk = onDiskPath(p);
  return onDisk === p ? [p] : [onDisk, p];
}

/**
 * True when `p` is one of the security switches at its place in a `.lax` data
 * dir, by the spelling given or by the name it has on disk. Only at that
 * location: a user's own project `config.json` or `settings.json`, or one in
 * a workspace inside the data dir, is untouched.
 */
export function isLaxControlFile(p: string): boolean {
  return spellings(p).some((s) => {
    const below = belowDataDir(s);
    return below !== null && laxDataEntry(below)?.kind === "blocked";
  });
}

/** Where each switch sits under the data dir, "/"-separated (`cron/jobs.json`).
 *  Exported for the cross-seam contract test. */
export function laxControlFileBasenames(): string[] {
  return LAX_DATA_CATALOG.filter((e) => e.kind === "blocked").map((e) => e.rel.join("/"));
}

/**
 * The data-dir file `p` names, by the name it has on disk or by the spelling
 * given (`path` is whichever matched), with what it controls, or null when it
 * is the agent's own working data or not in the data dir at all. The app
 * reads back what it keeps there — as settings, schedules, code it loads,
 * programs it runs, the memory it reads into every chat — so a write by the
 * agent is put to the user, never made silently, unless the catalog lists the
 * location as working data. A location the catalog does not name is put to
 * the user too. Either spelling decides: a link inside the working data that
 * points at hooks.json writes hooks.json.
 */
export function laxApprovalGatedFile(p: string): { path: string; controls: string } | null {
  for (const s of spellings(p)) {
    const below = belowDataDir(s);
    const entry = below && laxDataEntry(below);
    if (!below || entry?.kind === "data") continue;
    // A configured data dir with another name may hold the workspace too (a
    // test or container layout), so only the files the catalog names are put
    // to the user there; an unlisted file is the workspace's.
    if (!entry && !belowLaxNamedDir(s)) continue;
    return { path: s, controls: entry?.note ?? UNLISTED_LAX_NOTE };
  }
  return null;
}
