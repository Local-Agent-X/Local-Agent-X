import { resolve, isAbsolute, join, basename, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { workspaceRoot, uploadsDir } from "../config.js";
import { createCallScope } from "../session/call-scope.js";

// Canonical real path that follows symlinks/junctions at every EXISTING
// segment. For a target that doesn't exist yet (write to a new file), the
// deepest existing ancestor is canonicalized and the absent tail re-appended,
// so a junction in the parent chain is resolved while the new leaf is kept.
// Rethrows only ELOOP (symlink cycle) so the caller can treat it as an attack.
//
// Lives HERE (not security/file-access.ts, which re-exports it) because path
// IDENTITY is a workspace concern consumed on both sides of the security
// boundary: the gates canonicalize targets, and the work-root registry below
// canonicalizes its anchor — on this box the workspace is a junction
// (…\local-agent-x\workspace → …\Documents\Local Agent X\workspace), so any
// subsystem that keys or compares a raw spelling splits one file into two.
export function realpathDeep(target: string): string {
  let tail = "";
  let cur = target;
  for (let i = 0; i < 64; i++) {
    try {
      const real = realpathSync(cur);
      return tail ? resolve(real, tail) : real;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ELOOP") throw e;
      const parent = dirname(cur);
      if (parent === cur) return target; // reached filesystem root unresolved
      tail = tail ? join(basename(cur), tail) : basename(cur);
      cur = parent;
    }
  }
  return target;
}

// The lexical + fully-symlink-resolved spellings of a path, deduped. The
// security layer's session allow-set (agent worktrees / project work roots)
// stores BOTH forms of every allowed path: the gate canonicalizes each write
// TARGET with realpathDeep before its containment check, so a worktree
// registered under a SYMLINKED base — the macOS os.tmpdir() case, where
// /var/folders/… is a symlink to /private/var/folders/… (WORKTREE_BASE lives
// there) — would otherwise never match its own realpath'd target and every
// parallel-build chunk-agent write was hard-blocked ("cannot write outside home
// directory even in unrestricted mode"). Storing both forms makes the allow-set
// match whichever spelling the target arrives in. realpathDeep of a NON-symlinked
// path equals its resolve(), so the two collapse to one entry and a non-symlinked
// allowed path behaves EXACTLY as before: this only ADDS matches for symlink-
// equivalent paths (the same inode on disk), never for genuinely different paths.
// realpathDeep tolerates a not-yet-created worktree (canonicalizes the deepest
// existing ancestor, keeps the absent tail) and only throws on a symlink cycle
// (ELOOP), swallowed here to the lexical form — a cyclic path is not a real
// worktree and must not widen the allow set. Lives HERE (path identity is a
// workspace concern) alongside realpathDeep it wraps, not in the security layer.
export function canonicalAllowForms(p: string): string[] {
  const lexical = resolve(p);
  let real = lexical;
  try {
    real = realpathDeep(lexical);
  } catch {
    // ELOOP (symlink cycle) — keep only the lexical form.
  }
  return real === lexical ? [lexical] : [lexical, real];
}

// A "/uploads/<file>" reference — the URL form web/mobile attachments carry —
// resolves to the on-disk uploads dir, NOT a drive-root path. basename() pins it
// to the flat uploads dir so "/uploads/../auth.json" can't escape. Matched before
// isAbsolute because "/uploads/x" reads as absolute on Windows.
const UPLOADS_REF = /^[/\\]uploads[/\\](.+)$/;

// Map a "/uploads/<file>" reference to its on-disk path, or null if it isn't
// one. Exported as the SINGLE source of truth for this mapping so the file tool
// (resolveAgentPath) and the SecurityLayer gate (evaluateFileAccess) resolve an
// attachment ref to the SAME path — otherwise the gate checks a root-level
// "/uploads/x" (outside the workspace → denied) while the tool opens the real
// uploads dir, which is both a TOCTOU and a false-deny in workspace/common mode.
export function mapUploadsRef(p: string): string | null {
  const m = UPLOADS_REF.exec(p);
  return m ? join(uploadsDir(), basename(m[1])) : null;
}

// An MSYS/Git-Bash drive path — "/c/Users/me/x" — is how an absolute Windows
// path is spelled in the shell this box actually spawns (shell-tool resolves Git
// Bash first on win32). node:path reads that leading drive letter as a DIRECTORY
// name — win32.resolve("/c/Users/me/x") is "C:\c\Users\me\x", anchored on the
// CWD's drive — so the path resolved to a bogus location OUTSIDE the workspace
// and every gate denied it. Net effect: the agent was locked out of its own
// workspace for using its own shell's native spelling. Measured 2026-07-29 as the
// largest single block class on this machine (~53 shell-boundary denials plus the
// bulk of the read-tool denials), e.g. `ls -la "/c/Users/me/Documents/Local Agent
// X/workspace/apps/foo"` blocked while the byte-identical "C:/Users/..." spelling
// of the same directory was allowed.
//
// Matched BEFORE isAbsolute for the same reason as UPLOADS_REF: a leading "/"
// reads as absolute on Windows. win32-ONLY — on POSIX "/c/Users" is a legitimate
// real directory and must never be rewritten. A single-letter first segment is
// unambiguous on Windows (no such root directory exists); "//server/share" has an
// empty first segment and "/tmp" a multi-char one, so neither matches.
//
// This grants NO new authority: it makes two spellings of the SAME target resolve
// identically, so a path reachable via "/c/..." is exactly one already reachable
// by typing "C:\...". Containment, sensitive-pattern and mode checks all still run
// on the translated path — "/c/Users/me/.ssh/id_rsa" stays blocked, as it was.
const MSYS_DRIVE_PATH = /^[/\\]([a-zA-Z])(?:[/\\](.*))?$/;

/**
 * Translate an MSYS/Git-Bash path ("/c/Users/me/x", "/tmp/x") to its Win32
 * spelling, or null when `p` isn't one — or when we aren't on Windows, where such
 * a path is a real POSIX directory. Exported as the SINGLE source of truth so the file tool
 * and the SecurityLayer gate agree on the target (same contract as mapUploadsRef).
 */
export function mapMsysDrivePath(p: string): string | null {
  if (process.platform !== "win32") return null;
  const tmp = MSYS_TMP_PATH.exec(p);
  if (tmp) return resolve(tmpdir(), tmp[1] ?? "");
  const m = MSYS_DRIVE_PATH.exec(p);
  if (!m) return null;
  return resolve(`${m[1].toUpperCase()}:\\`, m[2] ?? "");
}

// Git Bash's other user-facing spelling: its /tmp mount is the user's TEMP
// folder (Git for Windows' default fstab, "none /tmp usertemp"), the same
// directory os.tmpdir() reads from the env the shell inherits. `pwd` in a
// workspace under TEMP prints "/tmp/...", and read resolved that to C:\tmp\...
// and said the file did not exist (muse, two-bucket, 2026-09-17).
const MSYS_TMP_PATH = /^[/\\]tmp(?:[/\\](.*))?$/;

// ── Canonical resolver for AGENT-SUPPLIED file paths ──
//
// Every agent file tool (read / write / edit / delete) and the SecurityLayer
// that gates them MUST turn a raw `path` argument into an absolute path the
// same way, or the path the tool opens differs from the path security checked
// (a resolution TOCTOU). This function is that single source of truth.
//
// Rule: absolute paths pass through untouched; RELATIVE paths anchor to the
// WORKSPACE — the folder that holds the user's files — NOT process.cwd() and
// not the workspace's parent.
//
// It anchored to the PARENT until 2026-09-16, on the reasoning that the agent's
// convention is workspace-prefixed ("workspace/apps/<id>/index.html") so the
// parent makes that land inside the real workspace. The cost showed up the
// first time a user said what users actually say: "write it to
// notes/fleet-limits.md", with notes/ sitting in the workspace next to their
// other files. Both models fetched the right page, wrote the right content, and
// created a BRAND-NEW notes/ folder beside the workspace, where nobody would
// look (op-outcomes moved-docs-page, 2026-09-16). A path the user names is
// relative to the folder the user's files are in.
//
// The workspace-prefixed convention keeps working: a leading "workspace/" is
// stripped, so "workspace/apps/x/index.html" and "apps/x/index.html" name the
// same file instead of producing <workspace>/workspace/apps/…. Every prompt and
// tool description that teaches the prefixed form stays correct.
//
// Anchors that move WITH this one (they are one convention, not three): the
// bash/process default cwd (tools/shell-tool.ts, tools/process-session.ts) and
// the glob/grep default search base. A relative path must mean the same folder
// whether the model writes it, searches it, or cd's to it.
// The pure resolver, parameterized by the workspace dir whose PARENT is the
// project root. resolveAgentPath (file tools) calls it with config.workspace;
// the SecurityLayer gate (evaluateFileAccess) calls it with its OWN workspace
// arg. Routing both through this ONE function means the gated path is
// byte-for-byte the opened path and the two can never drift — the exact
// split-brain that silently 404'd / denied attachment reads. Do NOT re-inline
// this logic at either callsite.
export function resolveAgentPathFrom(workspace: string, p: string, sessionId?: string): string {
  return resolveAgentPathIn(workspace, sessionWorkRootOf(sessionId), p);
}

/** The same resolution with the work root given, for a reader outside the
 *  turn that knows the session's folder from its record (the Artifacts panel
 *  opening a file a chat named by a path relative to its project). */
export function resolveAgentPathIn(workspace: string, workRoot: string | undefined, p: string): string {
  const upload = mapUploadsRef(p);
  if (upload) return upload;
  const msysDrive = mapMsysDrivePath(p);
  if (msysDrive) return msysDrive;
  // A leading "~" is the user's home, the same as every other path consumer
  // (sql-tools, email-config, http-egress-guard, shell-path-guard). Without
  // this a model passing "~/.zshrc" had it treated as workspace-RELATIVE and
  // glued onto the project root (".../Local Agent X/~/.zshrc") → File not found
  // on the first try, only working after the model re-sent an expanded path.
  // Expanding here, in the ONE resolver both the file tool and the security
  // gate call, means the gate evaluates the SAME real target the tool opens.
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return resolve(homedir(), p.slice(2));
  if (isAbsolute(p)) return resolve(p);
  if (workRoot) return resolve(workRoot, p);
  return resolve(workspace, stripWorkspacePrefix(p));
}

/** "workspace/notes/x" and "notes/x" name the same file: the prefixed form is
 *  the convention the prompt teaches, and the workspace is the anchor, so the
 *  segment would otherwise be doubled. Only a LEADING segment, and only the
 *  whole segment — "workspaces/x" and "my-workspace/x" are untouched. A bare
 *  "workspace" is the same convention with nothing after it and names the
 *  root itself; until 2026-09-22 only the slash-followed form was stripped,
 *  so `glob {path: "workspace"}` searched a nonexistent <workspace>/workspace
 *  and reported the user's files as absent.
 *
 *  Exported because a glob PATTERN carries the same convention
 *  ("workspace/apps/*​/index.html") but never reaches resolveAgentPathFrom —
 *  it is matched against the search base, so it needs the identical strip or
 *  the prefixed form silently matches nothing. */
export function stripWorkspacePrefix(p: string): string {
  const stripped = p.replace(/^\.[/\\]/, "").replace(/^workspace(?:[/\\]|$)/, "");
  return stripped === "" ? "." : stripped;
}

export function resolveAgentPath(p: string, sessionId?: string): string {
  return resolveAgentPathFrom(workspaceRoot(), p, sessionId);
}

// ── Per-session work-root anchor ──
//
// A worker run sanctioned to operate on a project OUTSIDE the data root
// (auto-build chunk workers) registers its project dir here; RELATIVE agent
// paths for that session anchor to the project instead of the project root
// above. Without this, a chunk worker's task says "all paths are relative to
// your project dir" while write("app/layout.tsx") actually landed in
// <Documents>/Local Agent X/app/ (live failure 2026-07-01). Registered and
// cleared by the agent driver (server/handler-events.ts) alongside the
// security layer's session allowed-paths, so the gate and the tool keep
// resolving identically — both call THIS resolver with the same sessionId.
const sessionWorkRoots = new Map<string, string>();
// A call the user approved from the inbox works where its run did.
const callWorkRoots = createCallScope<string | undefined>();

/** Run one call of `sessionId` with its relative paths and shell anchored at
 *  `root`, whatever the session's own root is or becomes meanwhile. */
export function withCallWorkRoot<R>(sessionId: string, root: string, fn: () => Promise<R>): Promise<R> {
  return callWorkRoots.run(sessionId, realpathDeep(resolve(root)), fn);
}

/** A root the call itself changes holds for the rest of the call too. */
function changeCallWorkRoot(sessionId: string, root: string | undefined): void {
  const call = callWorkRoots.of(sessionId);
  if (call) call.value = root;
}

const sessionWorkRootGenerations = new Map<string, number>();

function bumpSessionWorkRootGeneration(sessionId: string): number {
  const generation = (sessionWorkRootGenerations.get(sessionId) ?? 0) + 1;
  sessionWorkRootGenerations.set(sessionId, generation);
  return generation;
}

export function setSessionWorkRoot(sessionId: string, root: string): void {
  // Canonicalize at registration — the ONE chokepoint — so every resolver hit
  // and every downstream keyer (stale-read guard, security gate, git ops)
  // receives the junction-TARGET spelling and can never split one physical
  // project into two identities.
  if (sessionId && root) {
    const canonical = realpathDeep(resolve(root));
    sessionWorkRoots.set(sessionId, canonical);
    changeCallWorkRoot(sessionId, canonical);
    bumpSessionWorkRootGeneration(sessionId);
  }
}

export function clearSessionWorkRoot(sessionId: string): void {
  sessionWorkRoots.delete(sessionId);
  changeCallWorkRoot(sessionId, undefined);
  if (sessionId) bumpSessionWorkRootGeneration(sessionId);
}

/** Temporarily install a recovered session root without letting stale cleanup
 *  erase a newer owner. The returned disposer restores the prior root only if
 *  nobody has changed this session's root since installation. */
export function installSessionWorkRoot(sessionId: string, root: string): () => void {
  const previous = sessionWorkRoots.get(sessionId);
  setSessionWorkRoot(sessionId, root);
  const installedGeneration = sessionWorkRootGenerations.get(sessionId);
  return () => {
    if (sessionWorkRootGenerations.get(sessionId) !== installedGeneration) return;
    if (previous) setSessionWorkRoot(sessionId, previous);
    else clearSessionWorkRoot(sessionId);
  };
}

/** The registered work root for a session, if any. Consumers beyond the
 *  resolver: bash's default cwd and glob/grep's default search base must
 *  agree with where relative file paths anchor, or the worker's tools
 *  contradict each other about what "here" means. */
export function sessionWorkRootOf(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  const call = callWorkRoots.of(sessionId);
  return call ? call.value : sessionWorkRoots.get(sessionId);
}

/** The tool-executor-injected session id from a tool's args, if present.
 *  A tool passes this into resolveAgentPath for every path argument: the
 *  file-access gate resolved the same argument with the call's session, so a
 *  session with a registered work root anchors it there on both sides. */
export { sessionIdOf } from "../tool-execution/internal-args.js";

// The project root — the parent of the workspace, the SAME anchor relative agent
// paths resolve against (see resolveAgentPathFrom). The default working
// directory for shell-class tools (bash / process_start) when the caller gives
// none: without it they inherited the SERVER process cwd, so a relative command
// like `cat notes.txt` looked in the install dir instead of the project and
// failed until the model retried with an absolute path — while the bash gate
// already ASSUMES relative tokens resolve inside the project. Anchoring here
// makes the runtime match the gate and the file tools.
export function projectRoot(): string {
  return resolve(workspaceRoot(), "..");
}
