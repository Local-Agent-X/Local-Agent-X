/**
 * The change set of a publish — exactly what would ship, from git itself.
 *
 *   git-push          a push dry run with the agent's args (push-dry-run.ts) names
 *                     every ref it would update; each is reviewed old..new
 *                     (a new branch from its merge-base with the remote's
 *                     default branch, else from before its oldest commit not
 *                     yet on any remote).
 *   deploy /          the CLI uploads the working tree, so: commits not on the
 *   package-publish   upstream (else the remote default branch) PLUS every
 *                     uncommitted and untracked change. A deploy that names
 *                     the files it uploads (`firebase deploy --only
 *                     remoteconfig`, `wrangler pages deploy site`) is limited
 *                     to those files.
 *   release           gh release create: commits since the previous tag.
 *                     gh pr merge: the current branch's pushed commits against
 *                     the remote default branch.
 *
 *   commit, then     `git add -A && git commit … && git push`, the ordinary way to
 *   push             ship: the commit does not exist yet, but everything it can
 *                    contain is in the working tree, so the review reads what
 *                    the branch has not pushed PLUS every uncommitted and
 *                    untracked change — a superset of what the push sends, the
 *                    same view a deploy gets. Only for a push of the checked-out
 *                    branch, and only when every earlier change is a commit.
 *
 * Anything that cannot be worked out — not a git repository, git missing, a
 * dry run that failed, a PR named by number, a directory set at runtime, a
 * checkout, pull, rebase or reset the same command makes before it publishes,
 * or a commit before a push of some other ref — is reported as UNKNOWN with
 * its reason. So is a command the publish table does not know whose word names
 * no folder here (`vercel <new command>`). It is never silently passed.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { CommitOperation, PublishOperation } from "../publish-operation.js";
import type { ChangeSet, ChangeSetPart, RefUpdate } from "./change-set-types.js";
import { pushDryRun } from "./push-dry-run.js";
import {
  anyIgnored, baseBeforeUnpushed, ChangeUnreadableError, commitOf, commitsIn, currentBranch, diffBetween, emptyTree, mergeBase,
  pathspecs, pickRemote, previousTag, remoteDefaultRef, projectFolderOf, repoPathOf, repoRootOf, untrackedFiles, upstreamOf,
} from "./git-queries.js";
import { firebaseDeployPaths } from "./firebase-deploy-scope.js";
import { supabaseDeployPaths } from "./supabase-deploy-scope.js";
import { pagesDeployScope } from "./pages-deploy-scope.js";

/** `notSeen`: what else the command may do that the part cannot show; the gate reports it. */
type PartResult = (ChangeSetPart & { notSeen?: string }) | { reason: string; unsafe?: true; unrecognized?: true };

/** A change git could not read is unknown, with git's reason; anything else is a fault. */
function unreadable(e: unknown): PartResult {
  if (e instanceof ChangeUnreadableError) return { reason: e.message };
  throw e;
}

export async function computeChangeSet(ops: PublishOperation[]): Promise<ChangeSet> {
  const parts: ChangeSetPart[] = [];
  const unknown: ChangeSet["unknown"] = [];
  // One review reads what two commands ship alike; each still goes to its own place.
  const seen = new Map<string, ChangeSetPart | null>();
  for (const op of ops) {
    const key = JSON.stringify([op.kind, op.cwd, op.pushArgs ?? [], op.gitOptions ?? [], op.gitEnv ?? [], op.explicitTarget ?? "", op.repoChangedBefore ?? "", op.uploads ?? null, op.ranBefore ?? "", op.alsoNames ?? [], op.namesUnknownPlace ?? false, op.unrecognized ?? "", op.unknownCommand ?? ""]);
    if (seen.has(key)) {
      if (op.destination) seen.get(key)?.destinations?.push(op.destination);
      continue;
    }
    seen.set(key, null);
    const result = await partFor(op).catch(unreadable);
    if ("reason" in result) unknown.push({ label: op.label, cwd: op.cwd, reason: result.reason, ...(result.unsafe ? { unsafe: true as const } : {}), ...(result.unrecognized ? { unrecognized: true as const } : {}) });
    else {
      const { notSeen, ...shipped } = result;
      const part: ChangeSetPart = { ...shipped, ...(op.command ? { command: op.command } : {}), ...(op.destination ? { destinations: [op.destination] } : {}) };
      seen.set(key, part);
      if (notSeen) unknown.push({ label: op.label, cwd: op.cwd, reason: notSeen });
      parts.push(part);
    }
  }
  const identity = [
    ...parts.map((p) => p.identity),
    ...unknown.map((u) => `unknown|${u.label}|${u.cwd}|${u.reason}`),
  ].join("\n--\n");
  return { parts, unknown, fingerprint: createHash("sha256").update(identity).digest("hex") };
}

/**
 * The change set of a commit that is not made yet: every uncommitted and
 * untracked change against HEAD, which is everything the commit could contain
 * (a superset when only some files are staged). Reviewed before the commit
 * for a model whose profile asks for it (tool-execution/commit-review-gate.ts).
 * A commit whose repository cannot be read is UNKNOWN, as a publish is.
 */
export async function computeCommitChangeSet(ops: readonly CommitOperation[]): Promise<ChangeSet> {
  const parts: ChangeSetPart[] = [];
  const unknown: ChangeSet["unknown"] = [];
  const seen = new Set<string>();
  for (const op of ops) {
    if (seen.has(op.cwd)) continue;
    seen.add(op.cwd);
    const result = await commitPart(op).catch(unreadable);
    if ("reason" in result) unknown.push({ label: op.label, cwd: op.cwd, reason: result.reason });
    else parts.push({ ...result, command: op.command });
  }
  const identity = [...parts.map((p) => p.identity), ...unknown.map((u) => `unknown|${u.label}|${u.cwd}|${u.reason}`)].join("\n--\n");
  return { parts, unknown, fingerprint: createHash("sha256").update(identity).digest("hex") };
}

async function commitPart(op: CommitOperation): Promise<PartResult> {
  if (op.cwdUncertain) return { reason: "the command changes directory through a variable, so which repository it commits in is only known at run time" };
  const repo = await repoRootOf(op.cwd);
  if ("reason" in repo) return repo;
  const head = await commitOf(repo.root, "HEAD");
  const diff = await diffBetween(repo.root, head ?? await emptyTree(repo.root));
  const untracked = await untrackedFiles(repo.root);
  return {
    kind: "commit", label: op.label, repoRoot: repo.root,
    baseLabel: head ? "HEAD (the last commit)" : "nothing: the repository has no commit yet",
    commits: [], commitsTruncated: false,
    files: [...diff.files, ...untracked.files],
    fileDiffs: [...diff.fileDiffs, ...untracked.fileDiffs],
    diffTruncated: diff.truncated,
    includesWorkingTree: true,
    identity: `commit|${repo.root}|${head ?? "unborn"}|${diff.sha256}|${untracked.identity}`,
  };
}

async function partFor(op: PublishOperation): Promise<PartResult> {
  if (op.cwdUncertain) return { reason: "the command changes directory through a variable, so which repository it publishes from is only known at run time" };
  if (op.unrecognized && !existsSync(resolve(op.cwd, op.unrecognized))) {
    return { unrecognized: true, reason: `"${op.unrecognized}" is not on the list of commands known to ship nothing, and nothing named ${op.unrecognized} is in ${op.cwd} to deploy, so this may be a command that publishes nothing` };
  }
  if (op.unknownCommand) return { unrecognized: true, reason: `"${op.unknownCommand}" is not on the list of this tool's commands, so it may deploy something or nothing` };
  const repo = await repoRootOf(op.cwd);
  if ("reason" in repo) return repo;
  if (op.repoChangedBefore) {
    if (op.commitsFromWorkingTree && await pushesCheckedOutBranch(op, repo.root)) return commitThenPushPart(op, repo.root);
    return { reason: `the command runs ${op.repoChangedBefore} before ${op.label}, so what it publishes does not exist until that has run; run ${op.repoChangedBefore} in its own call, then publish in the next one and it gets reviewed` };
  }
  if (op.kind === "git-push") return pushPart(op, repo.root);
  if (op.kind === "release") return releasePart(op, repo.root);
  return workingTreePart(op, repo.root);
}

async function pushPart(op: PublishOperation, root: string): Promise<PartResult> {
  const dry = await pushDryRun(op.cwd, op.pushArgs ?? [], op);
  if (!dry.ok) return { reason: dry.reason, ...(dry.unsafe ? { unsafe: true as const } : {}) };
  const remote = await pickRemote(root, op.pushArgs);
  const defaultRef = await remoteDefaultRef(root, remote);
  const refs: RefUpdate[] = [];
  const ranges = new Map<string, { base: string | null; head: string; baseLabel: string }>();
  for (const ref of dry.refs) {
    const newSha = ref.status === "deleted" ? undefined
      : (ref.localRef ? await commitOf(root, ref.localRef) : null) ?? (ref.newSha ? await commitOf(root, ref.newSha) : null) ?? undefined;
    const oldSha = ref.oldSha ? (await commitOf(root, ref.oldSha)) ?? ref.oldSha : undefined;
    refs.push({ ...ref, ...(oldSha ? { oldSha } : {}), ...(newSha ? { newSha } : {}) });
    if (!newSha || (ref.status !== "new" && ref.status !== "fast-forward" && ref.status !== "forced")) continue;
    let base: string | null = null;
    let baseLabel: string;
    if (ref.status === "fast-forward" && oldSha) {
      base = oldSha;
      baseLabel = `the remote's current ${ref.remoteRef}`;
    } else if (ref.status === "forced" && oldSha && await commitOf(root, oldSha)) {
      base = await mergeBase(root, oldSha, newSha);
      baseLabel = `the merge-base with the remote's current ${ref.remoteRef} (forced update)`;
    } else if (defaultRef) {
      base = await mergeBase(root, newSha, defaultRef);
      baseLabel = `the merge-base with ${defaultRef}`;
    } else {
      base = await baseBeforeUnpushed(root, newSha);
      baseLabel = "the parent of the oldest commit no remote has yet";
    }
    ranges.set(`${base ?? ""}..${newSha}`, { base, head: newSha, baseLabel });
  }
  const part: ChangeSetPart = {
    kind: op.kind, label: op.label, repoRoot: root, refs, ...(remote ? { remote } : {}), baseLabel: "", commits: [], commitsTruncated: false,
    files: [], fileDiffs: [], diffTruncated: false, includesWorkingTree: false,
    identity: `push|${root}|${refs.map((r) => `${r.remoteRef} ${r.status} ${r.oldSha ?? ""} ${r.newSha ?? ""}`).sort().join(";")}`,
  };
  const empty = await emptyTree(root);
  const seenCommits = new Set<string>();
  const labels: string[] = [];
  for (const range of ranges.values()) {
    const log = await commitsIn(root, range.base ? [`${range.base}..${range.head}`] : [range.head, "--not", "--remotes"]);
    for (const c of log.commits) if (!seenCommits.has(c.sha)) { seenCommits.add(c.sha); part.commits.push(c); }
    part.commitsTruncated ||= log.truncated;
    const diff = await diffBetween(root, range.base ?? empty, range.head);
    part.files.push(...diff.files);
    part.fileDiffs.push(...diff.fileDiffs);
    part.diffTruncated ||= diff.truncated;
    labels.push(range.baseLabel);
  }
  part.baseLabel = [...new Set(labels)].join("; ");
  return dry.notSeen ? { ...part, notSeen: dry.notSeen } : part;
}

async function workingTreePart(op: PublishOperation, root: string): Promise<PartResult> {
  const head = await commitOf(root, "HEAD");
  const { base, baseLabel } = await compareBase(root, head);
  const empty = await emptyTree(root);
  const upload = await uploadScope(op, root);
  const from = upload && "paths" in upload ? null : await foldersItShipsFrom(op, root);
  const scope = upload && "paths" in upload ? upload.paths : null;
  const wholeBecause = upload && "why" in upload ? `; the whole working tree and not only the folder it names, because ${upload.why}` : "";
  const commitRange = base ? [`${base}..${head}`] : [head ?? "", "--not", "--remotes"];
  const log = head ? await commitsIn(root, [...commitRange, ...pathspecs(scope ?? undefined)]) : { commits: [], truncated: false };
  const diff = await diffBetween(root, base ?? empty, undefined, scope ?? undefined);
  const untracked = await untrackedFiles(root, scope ?? undefined);
  return {
    kind: op.kind, label: op.label, repoRoot: root,
    baseLabel: scope ? `${baseLabel}, limited to what ${op.label} uploads (${scope.join(", ")})` : `${baseLabel}${wholeBecause}`,
    commits: log.commits, commitsTruncated: log.truncated,
    files: [...diff.files, ...untracked.files],
    fileDiffs: [...diff.fileDiffs, ...untracked.fileDiffs],
    diffTruncated: diff.truncated,
    includesWorkingTree: true,
    ...from,
    ...(scope ? { only: scope } : {}),
    identity: `tree|${root}|${head ?? "unborn"}|${base ?? "empty"}|${from ? `in:${[from.runsIn, ...(from.alsoFrom ?? [])].join(",")}|` : ""}${scope ? `only:${scope.join(",")}|` : ""}${diff.sha256}|${untracked.identity}`,
  };
}

/** The folder a deploy or package publish runs in, and the others its command names
 *  (`--dir=../site`), when together they are less than the repository: every such
 *  tool takes its project from there, whatever it is called. null when one of them
 *  is the whole repository, or is known only to the shell. A push sends commits,
 *  from wherever it runs. */
async function foldersItShipsFrom(op: PublishOperation, root: string): Promise<{ runsIn: string; alsoFrom?: string[] } | null> {
  if ((op.kind !== "deploy" && op.kind !== "package-publish") || op.namesUnknownPlace) return null;
  const runsIn = await repoPathOf(root, op.cwd);
  const named = await Promise.all((op.alsoNames ?? []).map((place) => projectFolderOf(root, place)));
  if (!runsIn || named.includes("")) return null;
  const alsoFrom = [...new Set(named.filter((folder) => folder !== null))];
  return { runsIn, ...(alsoFrom.length ? { alsoFrom } : {}) };
}

/** The files a deploy uploads, when its command names them: one scope module per
 *  service (firebase-deploy-scope.ts, supabase-deploy-scope.ts, pages-deploy-scope.ts).
 *  Anything else reviews the whole working tree, as for every deploy whose upload
 *  cannot be named for certain (a bundler that follows imports anywhere: vercel,
 *  netlify, wrangler deploy, eas update); `why` says so where the module knows.
 *  A file git ignores would ship with no diff to show it, so that one is reviewed as
 *  the whole tree too. */
async function uploadScope(op: PublishOperation, root: string): Promise<{ paths: string[] } | { why: string } | null> {
  const upload = op.uploads;
  if (!upload) return null;
  if (upload.tool === "wrangler") return pagesDeployScope(op, root, upload.directory);
  const paths = upload.tool === "firebase"
    ? await firebaseDeployPaths(op.cwd, root, upload.only)
    : await supabaseDeployPaths(op.cwd, root, upload);
  if (!paths) return null;
  return (await anyIgnored(root, paths)) === false ? { paths } : null;
}

/** Does the push send the checked-out branch, and only it? `git push`,
 *  `git push origin`, `git push -u origin HEAD` and `git push origin <branch>`
 *  do; a push naming another ref, a refspec, or --all/--tags/--mirror does
 *  not, and the commit about to be made says nothing about what that sends. */
async function pushesCheckedOutBranch(op: PublishOperation, root: string): Promise<boolean> {
  const args = op.pushArgs ?? [];
  if (args.some((a) => /^--(?:all|branches|mirror|tags|follow-tags|delete|prune)$/.test(a) || a === "-d")) return false;
  const positional = args.filter((a) => !a.startsWith("-"));
  if (positional.length <= 1) return true;
  if (positional.length > 2) return false;
  const branch = await currentBranch(root);
  return positional[1] === "HEAD" || (branch !== null && positional[1] === branch);
}

/** A push after a commit the same command makes: what the branch has not
 *  pushed plus every uncommitted and untracked change (see the header). */
async function commitThenPushPart(op: PublishOperation, root: string): Promise<PartResult> {
  const part = await workingTreePart(op, root);
  if ("reason" in part) return part;
  return {
    ...part,
    baseLabel: `${part.baseLabel}, plus every uncommitted and untracked change, because the ${op.repoChangedBefore} this command runs before pushing is not made yet; this is everything that commit could contain`,
    identity: `commit-then-push|${part.identity}`,
  };
}

/** What a working-tree publish is compared against: the upstream, else the
 *  remote's default branch, else nothing (the whole tree ships as new). */
async function compareBase(root: string, head: string | null): Promise<{ base: string | null; baseLabel: string }> {
  const upstream = head ? await upstreamOf(root) : null;
  if (head && upstream) {
    const base = await mergeBase(root, head, upstream);
    if (base) return { base, baseLabel: `${upstream} (the branch's upstream)` };
  }
  const defaultRef = await remoteDefaultRef(root, await pickRemote(root));
  if (head && defaultRef) {
    const base = await mergeBase(root, head, defaultRef);
    if (base) return { base, baseLabel: `${defaultRef} (the remote's default branch)` };
  }
  return { base: null, baseLabel: "nothing — no upstream or remote default branch, so the whole tree is new" };
}

async function releasePart(op: PublishOperation, root: string): Promise<PartResult> {
  const isMerge = op.label.startsWith("gh pr merge");
  let head: string | null;
  let base: string | null = null;
  let baseLabel = "";
  if (isMerge) {
    const branch = await currentBranch(root);
    if (op.explicitTarget && op.explicitTarget !== branch) {
      return { reason: `gh pr merge ${op.explicitTarget} names a pull request whose commits are not the checked-out branch, so its diff is not in the local repository` };
    }
    // The PR holds what was PUSHED, not local commits the push never sent.
    head = (await commitOf(root, "@{u}")) ?? (await commitOf(root, "HEAD"));
    const defaultRef = await remoteDefaultRef(root, await pickRemote(root));
    if (head && defaultRef) { base = await mergeBase(root, head, defaultRef); baseLabel = `${defaultRef} (the branch it merges into)`; }
    if (!base) return { reason: "the remote's default branch is not known locally, so what the merge brings in cannot be computed" };
  } else {
    head = await commitOf(root, "HEAD");
    const tag = await previousTag(root, op.explicitTarget);
    if (tag) { base = await commitOf(root, tag); baseLabel = `${tag} (the previous release tag)`; }
    if (!base && head) {
      const defaultRef = await remoteDefaultRef(root, await pickRemote(root));
      if (defaultRef) { base = await mergeBase(root, head, defaultRef); baseLabel = `${defaultRef} (no earlier tag)`; }
    }
    if (!base) return { reason: "there is no earlier tag or remote default branch to say what this release adds" };
  }
  if (!head) return { reason: "the repository has no commits" };
  const log = await commitsIn(root, [`${base}..${head}`]);
  const diff = await diffBetween(root, base, head);
  return {
    kind: op.kind, label: op.label, repoRoot: root, baseLabel,
    commits: log.commits, commitsTruncated: log.truncated,
    files: diff.files, fileDiffs: diff.fileDiffs, diffTruncated: diff.truncated,
    includesWorkingTree: false,
    identity: `release|${root}|${op.label}|${base}..${head}`,
  };
}
