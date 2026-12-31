import { resolve, relative, dirname, basename, isAbsolute, sep } from "node:path";
import type { SecurityDecision } from "../../types.js";
import { USER_HINTS } from "../../types.js";
import type { FileAccessMode } from "./types.js";
import type { PathArgSpec } from "../../tool-registry.js";
import { classifySensitivePath, isDotenvFile } from "./sensitive-paths.js";
import { SYSTEM_DIR_PATTERNS } from "./catastrophic-paths.js";
import { gitPlaceRefusal, namesGitPlace } from "./git-metadata.js";
import { isLaxControlFile, isAppAtRestSecretUnderLax, leaksAppData } from "./lax-control-files.js";
import { onDiskPath } from "./on-disk-name.js";
import { resolveAgentPathFrom, realpathDeep, sessionWorkRootOf } from "../../workspace/paths.js";
import { getLaxDir } from "../../lax-data-dir.js";
import { pathIsWithin } from "./path-within.js";
import { isLocalPath } from "./local-path.js";
import { INSTALL_CHANGE_ROUTE, protectedFolderOf } from "./install-root.js";
import { DISPOSABLE_SANDBOX_HINT, isDisposableSandbox } from "./disposable-sandbox.js";

// The containment predicate lives in a leaf (install-root.ts needs it too);
// re-exported so its many consumers keep importing it from here.
export { pathIsWithin } from "./path-within.js";

// Whether a (already case-normalized) path matches any always-blocked sensitive
// rule: the regex catalog below OR the app's own at-rest key/seed files under
// its data dir. ONE checker so the pre-dispatch gate and the read sink stay in
// lockstep.
export function matchesSensitivePath(normalized: string): RegExp | "app-at-rest-secret" | "sensitive-catalog" | null {
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(normalized)) return pattern;
  }
  // No unanchored password|secret|credential keyword scan here. Those substrings
  // fire on any path segment (docs/password-policy.md, config/credentials.yaml,
  // audit/secrets.md) — ordinary non-source files a "do-anything" harness must be
  // able to read — and the source carve-out that used to guard them only covered
  // known code extensions, not docs/config. The anchored classifySensitivePath
  // catalog below IS the credential-file test (basename / extension / cred-dir
  // shape), the SAME leaf the read-taint classifier uses, so the gate and taint
  // agree on "what is a credential file" and neither hard-blocks a policy doc.
  // The gate = its regexes ∪ the shared credential-file catalog. The catalog
  // (security/sensitive-paths.ts) is the SAME shape-checker the read-taint
  // classifier uses, so the gate is a provable SUPERSET of taint — it can never
  // miss a credential file the taint path flags (.pgpass, id_ecdsa,
  // .databrickscfg, .keychain-db, age/keys.txt, .my.cnf, …). The regexes above
  // stay additive (some match broader substrings, e.g. /id_rsa/i), so adding the
  // catalog only widens the gate — no newly-allowed sensitive reads.
  if (classifySensitivePath(normalized)) return "sensitive-catalog";
  if (isAppAtRestSecretUnderLax(normalized)) return "app-at-rest-secret";
  return null;
}

// ── Sensitive path patterns (always blocked for read/write/edit) ──

const SENSITIVE_PATTERNS = [
  /[/\\]\.ssh[/\\]/i,
  /[/\\]\.aws[/\\]/i,
  /[/\\]\.gnupg[/\\]/i,
  /[/\\]\.kube[/\\]/i,
  /[/\\]\.env$/i,
  /[/\\]\.env\.(?!(?:[\w-]+\.)*(?:example|sample|template|dist)$)/i, // a template (isEnvTemplate) is an ordinary file
  /id_rsa/i,
  /id_ed25519/i,
  /[/\\]\.netrc/i,
  /[/\\]\.npmrc/i,
  /[/\\]\.pypirc/i,
  /[/\\]auth\.json/i,
  /[/\\]\.git[/\\]config/i,
  /[/\\]\.docker[/\\]config\.json/i,         // Docker credentials
  /[/\\]\.kube[/\\]config/i,                 // Kubernetes config
  /\.pem$/i,                                  // PEM certificates/keys
  /\.key$/i,                                  // Private key files
  /\.p12$/i,                                  // PKCS12 files
  /\.pfx$/i,                                  // PFX files
  /\.jks$/i,                                  // Java keystore
  /[/\\]\.config[/\\]gcloud/i,               // Google Cloud config
  /[/\\]\.azure[/\\]/i,                       // Azure config
  /[/\\]\.terraform[/\\]/i,                   // Terraform state
  /terraform\.tfstate/i,                      // Terraform state file
  /[/\\]\.vault-token/i,                      // HashiCorp Vault token
  /[/\\]\.boto$/i,                            // AWS boto config
];

// Canonical real path — implementation moved to workspace/paths.ts (the
// work-root registry there must canonicalize with the SAME resolver the gates
// use, and importing from here would be a cycle). Re-exported so the many
// existing consumers (egress guard, shell detectors, layer-core, read-state,
// validated-io, run-sandboxed) keep their import path.
export { realpathDeep, canonicalAllowForms } from "../../workspace/paths.js";

// A work-rooted session (auto-build chunk worker) owns its project's env
// files: scaffolding <workRoot>/.env.local with placeholders is the sanctioned
// missing-credentials recovery (chunk-review/gate-done-when.ts), and the
// blanket .env deny forced workers to route around the gate (live 2026-07-02).
// Deliberately tight: ONLY conventional env basenames (".env.key"/".env.pem"
// stay blocked — they also match key/cert patterns and this must never widen
// those), ONLY under the session's registered work root (both sides
// canonical), every other sensitive pattern still blocks inside the root, and
// content-level defenses (secret-shape taint, egress guard) stay fully armed.
const CONVENTIONAL_ENV_BASENAME = /^\.env(\.(local|development|production|test|example|sample|dev|prod|staging|ci))?$/i;

// Exported: the read-taint recorder (run-sandboxed.ts) applies the SAME
// carve-out — otherwise the gate allows the env read and the taint layer then
// bricks the session's shell for it (the exact live collision this fixes).
export function isSanctionedWorkRootEnvFile(sessionId: string | undefined, realPath: string): boolean {
  if (!CONVENTIONAL_ENV_BASENAME.test(basename(realPath))) return false;
  const workRoot = sessionWorkRootOf(sessionId);
  if (!workRoot) return false;
  const rel = relative(workRoot, realPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Confine a caller-supplied path to `root`, symlink-safe. For HTTP file-serving
 * routes that read a user-supplied path under a fixed root (app files, the
 * static /uploads//videos//images//files//apps/ sinks). Returns the canonical
 * on-disk path to use, or `null` if the request escapes `root` lexically OR
 * through a symlink/junction, or resolves to a sensitive file or to the app's
 * own data.
 *
 * Invariant: no `root` makes the app's data dir servable (leaksAppData). A
 * workspace set to the data dir or to a folder around it, or an app folder that
 * is a link into it, would otherwise serve config.json, which holds the operator
 * token, to a paired phone. Only a folder of the data dir a route names itself
 * (uploads, brands, mission reports) is served from there.
 *
 * The per-route `startsWith(root)` / `relative(root,p).startsWith("..")` guards
 * were string-only: they collapse `..` but do NOT resolve symlinks, so a symlink
 * planted inside the root (a prompt-injected agent can `ln -s ~/.lax/auth.json
 * workspace/apps/foo/x.txt`) is followed on read, and a bare `startsWith` also
 * admits a sibling dir that shares the name as a string prefix. Canonicalizing
 * BOTH sides with realpathDeep (resolves every segment) and comparing with
 * relative() closes both, and matchesSensitivePath() reproduces the file-tool
 * sensitivity gate these raw routes skipped.
 *
 * Nothing is asked of the disk before the spelling has passed: a relative path
 * that climbs out of `root` is refused without a look at what is there, and one
 * that names another machine without that machine being contacted
 * (local-path.ts). Only a `root` the user keeps on a network share reaches one.
 */
export function confineToDir(root: string, requestedPath: string): string | null {
  if (root.includes("\x00") || requestedPath.includes("\x00")) return null;
  const named = resolve(root, requestedPath);
  if ((!isAbsolute(requestedPath) || !isLocalPath(named)) && leaves(resolve(root), named)) return null;
  let realRoot: string;
  let realPath: string;
  try {
    realRoot = realpathDeep(resolve(root));
    realPath = realpathDeep(resolve(realRoot, requestedPath));
  } catch {
    return null; // ELOOP (symlink cycle) → treat as an attack
  }
  if (leaves(realRoot, realPath)) return null;
  const normalized = process.platform === "win32" ? realPath.toLowerCase() : realPath;
  // The JS realpath keeps an 8.3 short name as typed, so the name on disk is asked about too.
  if (matchesSensitivePath(normalized) || sensitiveOnDisk(realPath)) return null;
  return leaksAppData(root, realPath) ? null : realPath;
}

/** Whether `path` is spelled as a place outside `root`. */
function leaves(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
}

// Folder names common mode treats as the user's own content.
const USER_FOLDER_NAMES = ["Downloads", "Documents", "Desktop", "Pictures", "Videos", "Music"];

// The directories common mode allows reads from. A literal ~/<Folder> list is
// wrong on Windows when OneDrive "Known Folder Move" is on: Documents, Desktop,
// and Pictures are redirected to %OneDrive%\<Folder> (e.g.
// C:\Users\me\OneDrive\Documents), so checking only ~/Documents misses the
// user's REAL Documents and common mode wrongly blocks it — the user had to go
// fully unrestricted just to read their own spreadsheet. OneDrive exports its
// root via env vars (OneDrive / OneDriveConsumer / OneDriveCommercial); read
// those and add the same folders under each root. Env-var lookups only — no
// filesystem probing, because this runs on every file tool call. Unset on
// non-OneDrive / non-Windows machines, so their behavior is unchanged.
// (A non-OneDrive KFM redirect to another drive would need the known-folder
// registry; OneDrive is the dominant case and is covered without that cost.)
export function userContentDirs(homeDir: string): string[] {
  const roots = new Set<string>([resolve(homeDir)]);
  for (const envVar of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {
    const root = process.env[envVar];
    if (root && root.trim()) roots.add(resolve(root));
  }
  const dirs: string[] = [];
  for (const root of roots) {
    for (const name of USER_FOLDER_NAMES) dirs.push(resolve(root, name));
  }
  return dirs;
}

// Every action a path spec in the policy table hands this gate changes the
// file except a read, so one the table adds is guarded from its first call.
// Naming the changing actions instead is how "delete", which no spec sends,
// stood in for delete_file and let the delete through.
function changesFile(action: string): boolean {
  const read: PathArgSpec["action"] = "read";
  return action !== read;
}

export function evaluateFileAccess(
  workspace: string,
  fileAccessMode: FileAccessMode,
  allowedPathCheck: (realPath: string, sessionId?: string) => boolean,
  action: string,
  rawPath: string,
  sessionId?: string,
): SecurityDecision {
  if (rawPath.includes("\x00")) {
    return { allowed: false, reason: "Blocked: null byte in file path", userHint: USER_HINTS.fileSystem };
  }

  // Resolve a RELATIVE agent path the SAME way the file tool that opens it does
  // (src/workspace/paths.ts → resolveAgentPath): anchored to the PROJECT ROOT
  // (workspace parent), never process.cwd(). Anchoring both sides to the same
  // root means the gated path is byte-for-byte the opened path — no resolution
  // TOCTOU. Absolute paths (incl. the sql layer's pre-resolved db path) pass
  // through unchanged.
  const rawWorkspace = resolve(workspace);
  // Resolve through the ONE shared resolver the file tool uses (resolveAgentPath
  // → resolveAgentPathFrom), parameterized by THIS gate's workspace. The gated
  // path is then byte-for-byte the path the tool opens — no second copy of the
  // "/uploads ref + absolute + project-root-relative" rule to drift out of sync
  // (the split-brain that silently broke attachment reads).
  const resolved = resolveAgentPathFrom(rawWorkspace, rawPath, sessionId);

  // Canonicalize BOTH the workspace root and the target to their real on-disk
  // paths before any containment check. realpathSync follows symlinks AND
  // Windows directory junctions at EVERY segment, not just the final one. The
  // agent workspace is commonly relocated (packaged app → ~/Documents) and
  // bridged back to <cwd>/workspace by a junction; a path traversing that
  // junction is lexically "outside" config.workspace but physically inside it.
  // lstat on the final segment can't see a mid-path junction — resolving the
  // whole path (and the workspace the same way) keeps the two comparable.
  workspace = realpathDeep(rawWorkspace);
  let realPath: string;
  try {
    realPath = realpathDeep(resolved);
  } catch (e) {
    // ELOOP = symlink cycle (attack). realpathDeep only rethrows this; ENOENT
    // for a not-yet-created write target is handled internally (ancestor walk).
    if ((e as NodeJS.ErrnoException).code === "ELOOP") {
      return { allowed: false, reason: "Blocked: symlink loop detected (possible attack)", userHint: USER_HINTS.fileSystem };
    }
    realPath = resolved;
  }

  // Capability-control files in the data dir are read-only to the file tools, in
  // EVERY access mode — placed above the mode branches precisely because
  // "unrestricted" must not mean "may rewrite my own permissions". Reads fall
  // through untouched; only mutation is refused. See isLaxControlFile. A
  // delete_file counts: a switch the agent removes goes back to its default,
  // which can be looser than what the user chose.
  if (changesFile(action)) {
    if (isLaxControlFile(realPath)) {
      return {
        allowed: false,
        reason: `Blocked: ${basename(realPath)} is a user-owned control file — it defines what you are allowed to do, so it cannot be rewritten directly.`,
        userHint: USER_HINTS.policy,
      };
    }
  }

  // The install folder is write-protected except the workspace, config/
  // included, and so are the runtimes the server runs programs from
  // (install-root.ts).
  // Above the mode branches for the same reason as the control files:
  // unrestricted access must not reach the engine the agent runs on. A
  // delete_file counts: trashing package.json breaks the install as surely as
  // overwriting it.
  const protectedFolder = changesFile(action) ? protectedFolderOf(realPath) : null;
  if (protectedFolder) {
    return {
      allowed: false,
      reason: protectedFolder.runtime
        ? `Blocked: cannot modify platform files — ${realPath} is inside ${protectedFolder.root}, which holds programs Local Agent X runs (its shell or its Node runtime) and is write-protected. Build apps and save files under the workspace instead.`
        : `Blocked: cannot modify platform files — ${realPath} is inside the Local Agent X install folder, which is write-protected except for the workspace. ${INSTALL_CHANGE_ROUTE}`,
      userHint: USER_HINTS.secrets,
    };
  }

  // Check for directory traversal (target resolved OUTSIDE the workspace).
  // pathIsWithin (not a bare relative().startsWith("..")) so a Windows
  // cross-drive / UNC target — where relative() returns an ABSOLUTE path that
  // doesn't start with ".." — is correctly treated as outside and still runs
  // the mode-confinement checks below (else confinement was void for any D:\ or
  // \\server\share path, the primary platform).
  if (!pathIsWithin(workspace, realPath)) {
    // Canonicalize home the SAME way the target was (realpathDeep above), so the
    // containment checks compare like with like. realPath has every symlink
    // segment resolved; a non-realpath'd home breaks the comparison whenever the
    // home prefix is itself a symlink (macOS temp homes live under /var, which is
    // a symlink to /private/var; a relocated/junctioned home does the same), and
    // common mode then wrongly blocks the user's own Documents/Downloads.
    const homeDir = realpathDeep(resolve(process.env.HOME || process.env.USERPROFILE || ""));

    // Unrestricted mode: allow reads/writes anywhere (except core protected files and system dirs)
    if (fileAccessMode === "unrestricted") {
      // Hard-block writes to system directories — even unrestricted mode can't
      // touch these. SYSTEM_DIR_PATTERNS is the SHARED authority (also the shell
      // rm catastrophic floor) so "system directory" means the same thing for
      // writes and deletes. Both floors here lift on a machine the operator
      // declared disposable (disposable-sandbox.ts), read only when one is hit.
      if (changesFile(action)) {
        for (const sysDir of SYSTEM_DIR_PATTERNS) {
          if (sysDir.test(realPath) && !isDisposableSandbox()) {
            return { allowed: false, reason: `Blocked: cannot write to system directory even in unrestricted mode. ${DISPOSABLE_SANDBOX_HINT}`, userHint: USER_HINTS.fileSystem };
          }
        }
        const projectRoot = resolve(workspace, "..");
        const inProject = pathIsWithin(projectRoot, realPath);
        const inHome = pathIsWithin(homeDir, realPath);
        const inAllowed = allowedPathCheck(realPath, sessionId);
        if (!inProject && !inHome && !inAllowed && !isDisposableSandbox()) {
          return { allowed: false, reason: `Blocked: cannot write outside home directory even in unrestricted mode. ${DISPOSABLE_SANDBOX_HINT}`, userHint: USER_HINTS.fileSystem };
        }
      }
      // Reads: allowed everywhere
    } else {
      // Workspace + Common modes: block writes outside workspace (allow worktree
      // paths). A delete_file is a write under another spelling: the read
      // branch below let it reach anything readable in these modes.
      if (changesFile(action)) {
        const inWt = allowedPathCheck(realPath, sessionId);
        if (!inWt) return { allowed: false, reason: "Blocked: cannot write files outside workspace directory", userHint: USER_HINTS.fileSystem };
      }

      // Reads: check based on mode
      const projectRoot = resolve(workspace, "..");
      // The agent's own data dir. Derive it from getLaxDir() — the ONE resolver
      // that honors LAX_DATA_DIR — not an inlined `~/.lax`, so this allow-set and
      // the place uploads/memory/config actually live (uploadsDir() etc.) can't
      // split-brain. realpathDeep so a symlinked data dir (e.g. /tmp→/private/tmp)
      // compares like-with-like against the realpath'd target.
      const laxDir = realpathDeep(resolve(getLaxDir()));
      const inWorkspace = pathIsWithin(workspace, realPath);
      const inProject = pathIsWithin(projectRoot, realPath);
      const inLax = pathIsWithin(laxDir, realPath);
      const inExtraAllowed = allowedPathCheck(realPath, sessionId);

      if (fileAccessMode === "workspace") {
        // Workspace-only is the WORKSPACE folder itself + everything under it,
        // plus the agent's own data dir (~/.lax: memory/config) and any session
        // worktree. NOT the workspace's PARENT — a user who points the workspace
        // at e.g. C:\Users\me\workspace must not thereby expose all of
        // C:\Users\me. (Children of the workspace are reachable via inWorkspace.)
        if (!inWorkspace && !inLax && !inExtraAllowed) {
          return { allowed: false, reason: "Blocked: workspace mode — reads restricted to the workspace folder only. Change to 'common' mode in Settings to access Downloads, Documents, etc.", userHint: USER_HINTS.fileSystem };
        }
      } else {
        const inUserDir = userContentDirs(homeDir).some((d) => pathIsWithin(d, realPath));
        if (!inProject && !inLax && !inUserDir && !inExtraAllowed) {
          return { allowed: false, reason: "Blocked: cannot read files outside project and user directories. Change to 'unrestricted' mode in Settings for full access.", userHint: USER_HINTS.fileSystem };
        }
      }
    }
  }

  // Block writes/edits/deletes to core agent files — CODE ENFORCED, not just
  // documented. Even if the AI is prompt-injected, it CANNOT weaken its own security
  if (changesFile(action)) {
    // Credential/secret files — sensitive in ANY project, so matched by pattern
    // everywhere (unanchored). The platform's ENGINE SOURCE (src/security.ts,
    // src/auth.ts, src/codex-client.ts, …) is deliberately NOT listed here: a
    // bare path-suffix regex like /src/auth.ts$/ ALSO matched a user app or a
    // foreign project's identically-named file and wrongly blocked the edit. The
    // engine is protected instead by the install-root check above, anchored to
    // where LAX is installed — a strict superset for the platform tree, with
    // zero false hits outside it.
    const coreProtectedFiles = [
      /[/\\]\.env$/i,                        // Environment secrets
      /[/\\]\.lax[/\\]secrets\./i,           // Encrypted secrets store
      /[/\\]\.lax[/\\]master\./i,            // Master encryption key
      /[/\\]\.lax[/\\]auth\.json$/i,         // OAuth tokens
    ];
    // The app's OWN at-rest key/seed files under its `.lax` data dir
    // (audit-key, audit-key.enc, secrets.*, master.*, secrets.salt, auth.json).
    // Derived from the ONE canonical enumeration (security/known-secrets.ts) so a
    // tool can't write/overwrite a key file the read-taint path also covers — the
    // `secrets.`/`master.`/`auth.json` regexes below predate the audit seed and
    // missed `audit-key`/`audit-key.enc`/`secrets.salt`; deriving here closes that.
    const blockedByCorePattern =
      isAppAtRestSecretUnderLax(resolved) ||
      isAppAtRestSecretUnderLax(realPath) ||
      coreProtectedFiles.some((pattern) => pattern.test(resolved) || pattern.test(realPath));
    if (blockedByCorePattern) {
      return {
        allowed: false,
        reason: `Blocked: protected platform file. Use the apps system to build custom interfaces.`,
        userHint: USER_HINTS.secrets,
      };
    }
  }

  const sensitive = sensitivePathRefusal(resolved, realPath, action, sessionId) ?? gitPlaceWriteRefusal(resolved, realPath, action);
  if (sensitive) return sensitive;

  // Hand back the canonical inode the checks above bound to (realPath). The
  // read sinks open THIS path with O_NOFOLLOW (see openValidatedRead) instead
  // of re-deriving a raw lexical path, so the inode validated here is the inode
  // opened — closing the symlink-swap TOCTOU (R4-19).
  return { allowed: true, reason: "File access allowed", canonicalPath: realPath };
}

/** The refusal of a write to a file that sends git to another place, or null. Not of a
 *  delete, which leaves nothing for git to follow, nor of a read: it holds no secret. */
function gitPlaceWriteRefusal(resolved: string, realPath: string, action: string): SecurityDecision | null {
  if (!changesFile(action) || action === "delete_file" || !(namesGitPlace(resolved) || namesGitPlace(realPath))) return null;
  return { allowed: false, reason: gitPlaceRefusal(realPath), userHint: USER_HINTS.gitPlace };
}

/** The sensitive-path refusal, checked against the resolved path, the real
 *  path and the name the file has on disk (sensitiveOnDisk), or null. Two reads are let through: a dotenv file's, delivered with
 *  every value masked (keys only; tool-execution/sensitive-read-taint.ts), so
 *  which credentials an app expects can be learned the one way that cannot
 *  leak them (2026-10-31: refused, the agent ran `cat .env | sed` itself and
 *  quarantined the chat); and the work-rooted session's own env file. */
function sensitivePathRefusal(resolved: string, realPath: string, action: string, sessionId: string | undefined): SecurityDecision | null {
  const normalizedResolved = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const normalizedRealPath = process.platform === "win32" ? realPath.toLowerCase() : realPath;
  const refusal = (match: NonNullable<ReturnType<typeof matchesSensitivePath>>): SecurityDecision => ({
    allowed: false,
    reason: `Blocked: matches sensitive path pattern ${typeof match === "string" ? match : match.source}`,
    userHint: USER_HINTS.secrets,
  });
  const match = matchesSensitivePath(normalizedResolved) ?? matchesSensitivePath(normalizedRealPath);
  if (match) {
    if (action === "read" && isDotenvFile(realPath)) return null;
    if (isSanctionedWorkRootEnvFile(sessionId, realPath)) return null;
    return refusal(match);
  }
  // Neither spelling as written is sensitive; the file it reaches may be.
  const underOtherName = sensitiveOnDisk(resolved);
  return underOtherName ? refusal(underOtherName) : null;
}

/**
 * The sensitive rule the file at `path` matches by the name the filesystem
 * gives it, or null. A path can reach a credential file without spelling it:
 * by an 8.3 short name (`AWS~1\credentials`), a stream suffix, a trailing dot
 * a shell drops (`.aws.\credentials`), or another casing on a volume that
 * ignores case. onDiskPath names the file each of those opens. No read is
 * let through here: the two exceptions the gate makes are for a file asked for
 * by its own name.
 */
export function sensitiveOnDisk(path: string): ReturnType<typeof matchesSensitivePath> {
  const onDisk = onDiskPath(path);
  return matchesSensitivePath(process.platform === "win32" ? onDisk.toLowerCase() : onDisk);
}

// The validated-inode open/read/write helpers (openValidatedRead /
// readValidatedFile / writeValidatedFile) live in ./validated-io.ts — they
// consume realpathDeep + matchesSensitivePath from here and are imported
// directly by the tool sinks, keeping this module to the policy decision.
