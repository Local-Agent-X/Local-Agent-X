/**
 * What a publish would ship, as git itself reports it. Produced by
 * change-set.ts, rendered into the reviewer's brief by
 * canonical-loop/publish-review-brief.ts, fingerprinted to key the verdict.
 */
import type { PublishKind } from "../publish-operation.js";
import type { PublishDestination } from "../publish-operation-destination.js";

/** One ref a `git push` would update (from `git push --dry-run --porcelain`). */
export interface RefUpdate {
  /** Remote ref it updates: refs/heads/main, refs/tags/v1. */
  remoteRef: string;
  /** Local side of the refspec: refs/heads/main, HEAD, (delete). */
  localRef: string;
  status: "new" | "fast-forward" | "forced" | "deleted" | "up-to-date" | "rejected"
    /** The remote lists it and a mirroring push would delete it, if the remote lets that push see it. */
    | "unknown";
  /** Full shas where git reports them. */
  oldSha?: string;
  newSha?: string;
  /** Rejected refs: git's reason (non-fast-forward, fetch first, …). */
  note?: string;
}

export interface ChangedFile {
  /** git --name-status letter(s): A, M, D, R100, … ; "??" for untracked. */
  status: string;
  path: string;
}

export interface FileDiff {
  path: string;
  /** The file's unified diff, header included. */
  text: string;
}

/** One place a publish sends code to (went-out.ts): a branch on a remote, by git's
 *  local record of it, or a deploy's destination. `label` is for people. */
export interface PublishPlace {
  id: string;
  label: string;
}

/** One publishing command's slice of what ships, or one commit's slice of
 *  what it would record (`commit`, reviewed before it is made). */
export interface ChangeSetPart {
  kind: PublishKind | "commit";
  /** The command, e.g. `git push origin main`. */
  label: string;
  /** The whole command line it came from (shell tools), flags included: the
   *  label drops them, and `-P live` or `--project` is where a deploy goes. */
  command?: string;
  repoRoot: string;
  /** git-push only. */
  refs?: RefUpdate[];
  /** git-push: the configured remote it goes to, when it names one. */
  remote?: string;
  /** A deploy or package publish: each place the call sends this to. */
  destinations?: PublishDestination[];
  /** A deploy whose command names the files it uploads: those, repository-relative. */
  only?: string[];
  /** What the diff is taken against, in words: "origin/main (upstream)". */
  baseLabel: string;
  commits: Array<{ sha: string; subject: string }>;
  /** More commits exist than are listed. */
  commitsTruncated: boolean;
  files: ChangedFile[];
  fileDiffs: FileDiff[];
  /** The diff text was longer than we kept; fileDiffs covers a prefix. */
  diffTruncated: boolean;
  /** Uncommitted and untracked files ship too (deploy / package publish). */
  includesWorkingTree: boolean;
  /** A deploy or package publish whose files could not be named: the folder it runs
   *  in, repository-relative, when that is not the whole repository. What lies
   *  outside it may be no part of what ships (tool-execution/publish-outside-findings.ts). */
  runsIn?: string;
  /** With `runsIn`: the other folders of the repository the command names. */
  alsoFrom?: string[];
  /** Content identity of this part — refs and shas, plus working-tree hashes. */
  identity: string;
}

export interface ChangeSet {
  parts: ChangeSetPart[];
  /** Publishing commands whose change set could not be determined, and why.
   *  Never silently passed: the gate reports every one. `unsafe` marks one
   *  refused because it could go somewhere or run something the review cannot
   *  see (push-dry-run.ts), not merely one whose diff could not be computed.
   *  `unrecognized` marks a command that may not be a publish at all. */
  unknown: Array<{ label: string; cwd: string; reason: string; unsafe?: true; unrecognized?: true }>;
  /** sha256 over every part's identity and every unknown reason — the key a
   *  verdict is cached under. A changed diff is a different fingerprint. */
  fingerprint: string;
}

/** No code would ship: every ref is up to date, rejected or a deletion, and
 *  there are no commits and no working-tree changes. (A remote-branch deletion
 *  has nothing to review; the irreversible floor asks about it separately.) */
export function changeSetIsEmpty(cs: ChangeSet): boolean {
  return cs.unknown.length === 0 && cs.parts.every((p) => p.commits.length === 0 && p.files.length === 0
    && (p.refs ?? []).every((r) => r.status === "up-to-date" || r.status === "rejected" || r.status === "deleted"));
}
