/**
 * Data Lineage — per-session TASK-ARTIFACT registry.
 *
 * Sibling of the external-content ingestion registry (external.ts), on a third
 * trust axis: not "did this session touch OUR secrets?" (taint.ts, gates
 * egress) and not "did it ingest UNTRUSTED off-box content?" (external.ts,
 * gates memory auto-promotion), but "which FILES did the agent itself CREATE
 * during this task?". Consumers are the verification-invariants campaign's
 * later chunks: the delete guard ("an agent-created file can't be hard-deleted
 * mid-task") and the verification trigger ("this turn wrote a persistent
 * deliverable — verify it landed").
 *
 * Membership is TOOL-CLASS keyed at the delivery point, like external.ts (D8):
 * the runSandboxedPhase hook enrolls the target of a SUCCESSFUL create-class
 * tool call (write / spreadsheet write / document create / pdf create+merge /
 * presentation create+from_outline / create_chart) — and ONLY when the file
 * did not exist pre-execute. An overwrite of a pre-existing user file is the
 * agent EDITING the user's data, not creating its own artifact; enrolling it
 * would let a later delete-guard chunk misclassify user files as disposable
 * agent output, the exact inversion this axis exists to prevent.
 *
 * Paths are stored realpathDeep-canonicalized (workspace/paths.ts — the same
 * symlink-resolving canonicalizer the security layer's allow-set and gates
 * use), and queries canonicalize the same way, so a symlinked spelling of a
 * recorded file (macOS /tmp → /private/tmp, junctioned workspaces) can never
 * split one inode into two identities across the record/query seam. String
 * canonicalization alone still misses CASE-variant spellings on
 * case-insensitive volumes (macOS/Windows defaults — realpathSync preserves
 * the query's casing), so isTaskArtifact falls back to inode ground truth on
 * a miss: stat the query and compare (dev, ino) against the session's stored
 * paths. Same inode on any volume matches; different files never do.
 *
 * Lifecycle mirrors external.ts: in-memory, STICKY for the session's life (no
 * production caller clears it — clearTaskArtifacts exists for tests, like
 * clearExternalIngestion), propagated parent←child alongside propagateTaint /
 * propagateExternalIngestion (handler-completion.ts): a sub-agent's created
 * deliverables belong to the parent's task once the sub-agent completes.
 */

import { statSync } from "node:fs";
import { resolve } from "node:path";
import { realpathDeep } from "../workspace/paths.js";

/** sessionId → realpathDeep-canonical absolute paths the agent created. */
const sessionArtifacts = new Map<string, Set<string>>();
/** sessionId → the artifacts whose bytes a fetching tool saved as they came
 *  (a download): the agent made the file, not what is in it. An edit of one
 *  by the agent makes it written (markArtifactWritten). */
const sessionFetched = new Map<string, Set<string>>();

/** How an artifact's contents came to be: written by the agent, or saved as
 *  fetched from off the machine (a download). */
export type ArtifactOrigin = "written" | "fetched";

/** Canonicalize one spelling of a path for membership identity. realpathDeep
 *  resolves every existing symlink segment and passes non-existent tails
 *  through lexically; it only rethrows ELOOP (symlink cycle — attack posture,
 *  security/layer treats it the same), for which the lexical resolve is the
 *  safe identity: a cycle can't BE a recorded artifact. */
function canonical(path: string): string {
	try {
		return realpathDeep(resolve(path));
	} catch {
		return resolve(path);
	}
}

/** A file's identity, exact. statSync's plain `ino` is a JS number, and an
 *  NTFS file id is 64-bit: beyond 2^53 it rounds, so two different files made
 *  side by side read as one (2026-11-15: 6 such pairs among 400 fresh files on
 *  the owner's volume, and a user's template read as the agent's own output).
 *  The bigint stat keeps every bit. */
function fileId(path: string): { dev: bigint; ino: bigint; birthtimeMs: number } | null {
	try {
		const s = statSync(path, { bigint: true });
		return { dev: s.dev, ino: s.ino, birthtimeMs: Number(s.birthtimeMs) };
	} catch {
		return null;
	}
}

const sameFile = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }): boolean => a.dev === b.dev && a.ino === b.ino;

/** Enroll a file the agent itself CREATED (did not exist pre-execute) via a
 *  successful create-class tool call. Caller passes the resolved absolute
 *  target; canonicalized again here so membership never depends on which
 *  spelling the recording site held. */
export function recordTaskArtifact(sessionId: string, realpath: string, origin: ArtifactOrigin = "written"): void {
	if (!sessionId || !realpath) return;
	let set = sessionArtifacts.get(sessionId);
	if (!set) {
		set = new Set();
		sessionArtifacts.set(sessionId, set);
	}
	const path = canonical(realpath);
	set.add(path);
	if (origin === "fetched") {
		let fetched = sessionFetched.get(sessionId);
		if (!fetched) sessionFetched.set(sessionId, fetched = new Set());
		fetched.add(path);
	} else {
		sessionFetched.get(sessionId)?.delete(path);
	}
}

/** The agent wrote into or edited `path`: if it was a download of this
 *  session's, what it holds now is the agent's own work. */
export function markArtifactWritten(sessionId: string, path: string): void {
	if (!sessionId || !path) return;
	sessionFetched.get(sessionId)?.delete(canonical(path));
}

/** Did this session's agent create this file? The query path is realpath-
 *  normalized, so a symlinked spelling of a recorded artifact still matches;
 *  on a canonical-string miss, inode identity ((dev, ino) of an EXISTING
 *  query target vs the stored paths) catches case-variant spellings on
 *  case-insensitive volumes — a differently-cased rm target must not slip
 *  past the delete guard. Zero false positives: a different file is a
 *  different inode. Best-effort stats — an unstat-able side just doesn't
 *  match. */
export function isTaskArtifact(sessionId: string, path: string): boolean {
	if (!sessionId || !path) return false;
	const set = sessionArtifacts.get(sessionId);
	if (!set || set.size === 0) return false;
	const query = canonical(path);
	if (set.has(query)) return true;
	const q = fileId(query);
	if (!q) return false; // query target doesn't exist — nothing to identity-match
	for (const stored of set) {
		const s = fileId(stored); // null: stored artifact since deleted/moved — skip
		if (s && sameFile(s, q)) return true;
	}
	return false;
}

/**
 * Un-enroll one artifact — the coherence counterpart of recordTaskArtifact for
 * the ONE production transition that moves an artifact out of the world:
 * delete_file routing it into the task trash (restore_file re-enrolls on
 * restore). Without this the entry is sticky, and a USER file later created at
 * the same path inherits the artifact's shell rm-deny — the guard protecting a
 * file the agent no longer owns. Canonicalizes exactly like record, and falls
 * back to inode identity when the query target still exists (case-variant
 * spellings, mirroring isTaskArtifact); a trashed file no longer stats, so the
 * canonical-string match is the load-bearing one there.
 */
export function unrecordTaskArtifact(sessionId: string, path: string): void {
	if (!sessionId || !path) return;
	const set = sessionArtifacts.get(sessionId);
	if (!set || set.size === 0) return;
	const query = canonical(path);
	const fetched = sessionFetched.get(sessionId);
	if (set.delete(query)) { fetched?.delete(query); return; }
	const q = fileId(query);
	if (!q) return; // gone from disk and not stored under this spelling — nothing to drop
	for (const stored of set) {
		const s = fileId(stored); // null: stored artifact since deleted/moved — skip
		if (s && sameFile(s, q)) {
			set.delete(stored);
			fetched?.delete(stored);
			return;
		}
	}
}

/** A folder the agent's own command made: the inode it made, and when.
 *  `ownOutputUntilMs`: the command that made it could only have put its own
 *  output there (extracted, copied, built), and had ended by then. */
interface FolderIdentity { dev: bigint; ino: bigint; birthtimeMs: number; ownOutputUntilMs?: number }

/** sessionId → canonical folder path → the folder the agent made there. */
const sessionFolders = new Map<string, Map<string, FolderIdentity>>();

/** Enroll a folder the agent's command made (absent before it, a folder
 *  after). Its birth time is what the delete proof measures its contents
 *  against (src/tool-execution/agent-made-folder.ts); a filesystem that keeps
 *  none records nothing. */
export function recordAgentFolder(sessionId: string, path: string, ownOutputUntilMs?: number): void {
	if (!sessionId || !path) return;
	let isDir = false;
	try { isDir = statSync(path).isDirectory(); } catch { return; /* gone already: nothing made */ }
	const s = fileId(path);
	if (!isDir || !s || !(s.birthtimeMs > 0)) return;
	let map = sessionFolders.get(sessionId);
	if (!map) {
		map = new Map();
		sessionFolders.set(sessionId, map);
	}
	map.set(canonical(path), ownOutputUntilMs === undefined ? s : { ...s, ownOutputUntilMs });
}

/** When this session's agent made the folder at `path`, or null: the folder
 *  there now must be the one it made (same inode and birth time), so a folder
 *  removed and replaced at that path is not its. */
export function agentFolderBirth(sessionId: string, path: string): number | null {
	const made = sessionFolders.get(sessionId)?.get(canonical(path));
	if (!made) return null;
	const s = fileId(path);
	if (!s) return null; // gone: nothing to delete
	return sameFile(s, made) && s.birthtimeMs === made.birthtimeMs ? made.birthtimeMs : null;
}

/** Until when everything born in the folder `sessionId`'s agent made at
 *  `path` was its making command's own output, or null when that command could
 *  have brought existing data in. */
export function agentFolderOwnOutputUntil(sessionId: string, path: string): number | null {
	return sessionFolders.get(sessionId)?.get(canonical(path))?.ownOutputUntilMs ?? null;
}

/** All artifacts recorded for the session (canonical spellings, copy). */
export function listTaskArtifacts(sessionId: string): string[] {
	return [...(sessionArtifacts.get(sessionId) ?? [])];
}

/** The artifacts whose contents the agent wrote: every one but a download it
 *  has not edited. What a figures check holds against a source, since a file
 *  saved as it came can only match where it came from. */
export function listWrittenTaskArtifacts(sessionId: string): string[] {
	const fetched = sessionFetched.get(sessionId);
	return listTaskArtifacts(sessionId).filter((p) => !fetched?.has(p));
}

/** Clear the session's registry — test hook, the silent counterpart of
 *  clearExternalIngestion. No production caller: artifacts live exactly as
 *  long as the session. */
export function clearTaskArtifacts(sessionId: string): void {
	sessionArtifacts.delete(sessionId);
	sessionFetched.delete(sessionId);
	sessionFolders.delete(sessionId);
}

/**
 * Propagate artifacts from a child (sub-agent) session to its parent,
 * mirroring propagateTaint / propagateExternalIngestion (handler-completion.ts
 * seam): files a sub-agent created are deliverables of the PARENT's task once
 * the completion flows back, so the parent's delete-guard and verification
 * trigger must see them. Returns the number of paths newly added to the
 * parent (for logging / tests). No-op when the child created nothing.
 */
export function propagateTaskArtifacts(childSessionId: string, parentSessionId: string): number {
	if (!childSessionId || !parentSessionId || childSessionId === parentSessionId) return 0;
	const folders = sessionFolders.get(childSessionId);
	if (folders && folders.size > 0) {
		const into = sessionFolders.get(parentSessionId) ?? new Map<string, FolderIdentity>();
		for (const [p, id] of folders) if (!into.has(p)) into.set(p, id);
		sessionFolders.set(parentSessionId, into);
	}
	const from = sessionArtifacts.get(childSessionId);
	if (!from || from.size === 0) return 0;
	let target = sessionArtifacts.get(parentSessionId);
	if (!target) {
		target = new Set();
		sessionArtifacts.set(parentSessionId, target);
	}
	const fetchedFrom = sessionFetched.get(childSessionId);
	let added = 0;
	for (const p of from) {
		if (!target.has(p)) {
			target.add(p);
			added++;
			// A download stays one in the parent; a file the parent already has stays as it has it.
			if (fetchedFrom?.has(p)) {
				let into = sessionFetched.get(parentSessionId);
				if (!into) sessionFetched.set(parentSessionId, into = new Set());
				into.add(p);
			}
		}
	}
	return added;
}
