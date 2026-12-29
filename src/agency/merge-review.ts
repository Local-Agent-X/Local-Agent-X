/**
 * Review of a code worker's branch before it merges (owner decision 3 in
 * docs/proposals/harness-worker-kinds.md): on by default for code, by the same
 * model with fresh eyes, findings go back to the worker at most twice, and a
 * branch with findings left after that is kept with them rather than merged.
 *
 * The reviewer is the regression auditor the turn loop already runs
 * (classifiers/regression-audit.ts: consumer breakage, data exposure, errors
 * that mask failures, weakened tests; conversation hidden). Here it reads the
 * worker's whole change, `git diff <base>...HEAD` in its worktree, rather than
 * the in-turn gate's evidence: that gate sees only files written with the file
 * tools, cut off at the auditor's limit, and stands aside for a frontier model
 * whose own check passed. A change bigger than one audit is reviewed in parts,
 * split by file and by hunk, so no part of it goes unread.
 *
 * Runs before the test gate (merge-gate.ts): the tests then check the change
 * as the review left it. A part the model gives no answer for is asked again
 * (auditPart); a review that still cannot run keeps the branch, as a test run
 * that cannot run does: nothing reviewed it.
 */
import { activeWorktrees, commitPendingWork, gitAsync } from "./worktree-core.js";
import { ownsWorktree } from "./worktree-recovery.js";
import { auditRegressionRisk, AUDIT_EVIDENCE_LIMIT } from "../classifiers/regression-audit.js";
import { BREAKER_COOLDOWN_MS } from "../classifiers/classify-with-llm.js";
import { resolveRegressionAuditProvider } from "../providers/resolve-regression-audit-provider.js";
import { defaultFindConsumers, extractChangedIdentifiers } from "../canonical-loop/public/regression-consumers.js";
import { join } from "node:path";
import { createLogger } from "../logger.js";
import { splitDiff } from "../publish-review/git-queries.js";
import { composeGitArgs, execGit } from "../git-safety.js";
import { loosenedCheckFacts, loosenedChecksNote, loosenedChecksSection } from "./loosened-checks.js";

const logger = createLogger("agency.merge-review");

/** `unchecked`: kept because the review could not be made, not for a finding. */
export type MergeReviewVerdict =
  | { merge: true; note: string }
  | { merge: false; branch: string; reason: string; unchecked?: true };

/** A branch a check kept, whether the check ran at all, and what else the
 *  harness has to say of the work (`notes`, as a merged branch's report has). */
export type KeptBranch = { branch: string; reason: string; unchecked?: true; noTests?: true; notes?: string };

/**
 * What a worker's result opens with when its branch was kept and no check put
 * the reason on its change: a check that could not run (the install or the
 * run on the base, shell access off, a reviewer that did not answer), or a
 * difference from the base that the test runs could not attribute to either
 * side (merge-gate-attribute.ts). That run did its work: reporting it failed
 * sent the owner to fix code nothing had faulted (the runs whose install on
 * the base did not finish, 2026-12-12). A branch the tests or the review
 * faulted is still a failed run, and so is one whose own test run gives no
 * results (merge-gate.ts).
 */
export function uncheckedKeepNote(kept: KeptBranch): string {
  return `[Not merged: no check settled whether this work is sound (${kept.reason}). The work is kept on branch ${kept.branch}. ` +
    `No check put a fault on it and none verified it, so it has not landed.]\n\n${kept.notes ?? ""}`;
}

/**
 * How the run whose branch a check kept is reported (server/handler-events.ts
 * `mergeBackRunWork`): failed, with the reason, when the tests or the review
 * faulted the work; finished, its result opening with the note above, when no
 * check ran.
 */
export function keptRunOutcome(kept: KeptBranch): { mergeSuccess: boolean; mergeFailure: string; branchNote: string; keptByGate?: true } {
  if (kept.unchecked) return { mergeSuccess: true, mergeFailure: "", branchNote: uncheckedKeepNote(kept) };
  return { mergeSuccess: false, mergeFailure: `kept on branch ${kept.branch}: ${kept.reason}`, branchNote: kept.notes ?? "", keptByGate: true };
}

export interface MergeReviewOptions {
  /** What the worker was asked to do: the review judges the change against it. */
  task?: string;
  /** Give the worker the findings and wait for it to finish its reply. */
  sendBack: (message: string) => Promise<void>;
  signal?: AbortSignal;
  audit?: typeof auditRegressionRisk;
  findConsumers?: typeof defaultFindConsumers;
  /** Test seam: the wait before a part with no answer is asked again. */
  askAgainAfterMs?: number;
}

/** Times findings go back to the worker before the branch is kept. */
export const REVIEW_SEND_BACKS = 2;
/** A change needing more audits than this is kept for the owner to review. */
const MAX_PARTS = 24;
const PARALLEL_AUDITS = 3;
/**
 * One part's limit. The auditor's own 45 s is the in-turn gate's, where a turn
 * waits on it; nothing waits on this review but the merge, whose tests run for
 * up to an hour after it, and a part is a full audit's worth of diff.
 */
const PART_TIMEOUT_MS = 180_000;
/** Times a part is asked before the review counts as one that could not run. */
export const ASKS_PER_PART = 3;
/** Generated files a reviewer cannot judge and that would crowd out the code. */
const SKIPPED = [":(exclude)package-lock.json", ":(exclude)pnpm-lock.yaml", ":(exclude)yarn.lock", ":(exclude)*.min.js"];
/** A file the project marks generated (`linguist-generated` in .gitattributes,
 *  GitHub's mark): a license list or a schema dump a script writes. */
const GENERATED = ":(attr:linguist-generated)";
const NOT_GENERATED = ":(exclude,attr:linguist-generated)";
/** Attributes are read from the base branch, the owner's, never the worker's:
 *  a mark the worker adds on its own branch cannot take its code out of review. */
const baseAttributes = (base: string): string[] => ["-c", `attr.tree=${base}`];

/**
 * Whether this git reads attributes from a tree (`attr.tree`, git 2.42). An
 * older git ignores the setting and would read the worker's own .gitattributes,
 * so there nothing is skipped as generated and the whole change is read.
 */
let readsBaseAttributes: Promise<boolean> | undefined;
function canSkipGenerated(cwd: string): Promise<boolean> {
  readsBaseAttributes ??= execGit(composeGitArgs(["--version"]), { cwd })
    .then((out) => {
      const [major, minor] = (/(\d+)\.(\d+)/.exec(out) ?? []).slice(1).map(Number);
      return major > 2 || (major === 2 && minor >= 42);
    })
    .catch(() => false);
  return readsBaseAttributes;
}

/**
 * Review the worker's branch, sending findings back up to REVIEW_SEND_BACKS
 * times. Null when there is nothing to review and the merge decides as
 * before: no worktree of this server's, a run that moved to a branch of its
 * own, or no change.
 */
export async function reviewWorkerBranch(agentId: string, opts: MergeReviewOptions): Promise<MergeReviewVerdict | null> {
  const wt = activeWorktrees.get(agentId);
  if (!wt || !ownsWorktree(wt)) return null;
  for (let round = 0; ; round++) {
    if (await gitAsync(["rev-parse", "--abbrev-ref", "HEAD"], wt.path) !== wt.branch) return null;
    await commitPendingWork(agentId, wt.path);
    const kept = (reason: string): MergeReviewVerdict => ({ merge: false, branch: wt.branch, reason });
    const unreviewed = (reason: string): MergeReviewVerdict => ({ merge: false, branch: wt.branch, reason, unchecked: true });
    const diff = await branchDiff(wt.path, wt.baseBranch);
    // Its size is the branch's own doing: kept as the work's fault, not as a check that could not run.
    if (diff === TOO_LARGE) return kept(tooLarge(`over ${Math.round(MAX_DIFF_BYTES / 1024)} KB`));
    if (!diff.trim()) return null;
    const facts = await loosenedCheckFacts(wt.path, wt.baseBranch);
    const review = await reviewDiff(diff, loosenedChecksSection(facts), wt.path, opts);
    logger.info(`[merge-review] ${agentId} round ${round + 1}: ${review.kind === "reviewed" ? `${review.findings.length} finding(s) over ${parts(review.parts)}, callers shown: ${review.callers || "none"}` : review.why}`);
    if (review.kind === "too large") return kept(review.why);
    if (review.kind === "unreviewed") return unreviewed(review.why);
    const rounds = round === 0 ? "" : ` after ${round} round${round === 1 ? "" : "s"} of fixes`;
    if (review.findings.length === 0) {
      const skipped = generatedNote(await generatedFiles(wt.path, wt.baseBranch));
      return { merge: true, note: `Reviewed by a fresh-eyes audit of the whole change (${parts(review.parts)})${rounds}: no findings.${skipped}` };
    }
    if (round >= REVIEW_SEND_BACKS) {
      return kept(`the review still found ${review.findings.length} problem(s) after ${REVIEW_SEND_BACKS} rounds of fixes: ${review.findings.join(" | ")}`);
    }
    await opts.sendBack(findingsMessage(review.findings, round + 1));
    if (opts.signal?.aborted) return kept("the run was stopped while fixing the review's findings");
  }
}

const TOO_LARGE = Symbol("too large");
/** More than MAX_PARTS full audits could read: never read further. */
const MAX_DIFF_BYTES = MAX_PARTS * AUDIT_EVIDENCE_LIMIT;

/** The branch's change against its base, read without holding the server, or TOO_LARGE past what the review can read. */
async function branchDiff(worktree: string, base: string): Promise<string | typeof TOO_LARGE> {
  try {
    const generated = await canSkipGenerated(worktree) ? [NOT_GENERATED] : [];
    const args = [...baseAttributes(base), "diff", `${base}...HEAD`, "--", ".", ...SKIPPED, ...generated];
    return await execGit(composeGitArgs(args), { cwd: worktree, maxBuffer: MAX_DIFF_BYTES });
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return TOO_LARGE;
    throw e;
  }
}

/** The branch's changed files the base branch marks generated, which the review did not read. */
async function generatedFiles(worktree: string, base: string): Promise<string[]> {
  if (!await canSkipGenerated(worktree)) return [];
  const out = await execGit(composeGitArgs([...baseAttributes(base), "diff", "--name-only", `${base}...HEAD`, "--", GENERATED]), { cwd: worktree });
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

function generatedNote(files: string[]): string {
  if (files.length === 0) return "";
  const named = files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");
  return ` Not read: ${files.length} file${files.length === 1 ? "" : "s"} .gitattributes marks generated (${named}).`;
}

function tooLarge(size: string): string {
  return `the change is too large to review in full (${size}): review it by hand, mark a generated file \`linguist-generated\` in the base branch's .gitattributes so the review skips it, or turn off Review workers' code`;
}

type DiffReview = { kind: "reviewed"; findings: string[]; parts: number; callers: string } | { kind: "unreviewed"; why: string } | { kind: "too large"; why: string };

/** `stated` is what the harness read from the whole diff: it opens every part's
 *  evidence, ahead of anything the auditor's own cut could drop. */
async function reviewDiff(diff: string, stated: string, worktree: string, opts: MergeReviewOptions): Promise<DiffReview> {
  const files = changedFiles(diff);
  const consumers = await (opts.findConsumers ?? defaultFindConsumers)(
    extractChangedIdentifiers(diff), files.map(file => join(worktree, file)), opts.signal,
  ).catch(() => "");
  const room = AUDIT_EVIDENCE_LIMIT - consumers.length - stated.length - 200;
  const chunks = diffReviewParts(diff, room);
  // Counted without the room `stated` takes: what it says never keeps a branch.
  const size = stated ? diffReviewParts(diff, room + stated.length).length : chunks.length;
  if (size > MAX_PARTS) {
    return { kind: "too large", why: tooLarge(`${Math.round(diff.length / 1024)} KB, ${size} parts`) };
  }
  const providerOverride = await resolveRegressionAuditProvider().catch(() => null) ?? undefined;
  const audit = opts.audit ?? auditRegressionRisk;
  const findings: string[] = [];
  for (let i = 0; i < chunks.length; i += PARALLEL_AUDITS) {
    const batch = chunks.slice(i, i + PARALLEL_AUDITS).map((chunk, j) => {
      const label = chunks.length > 1 ? `PART ${i + j + 1} OF ${chunks.length} OF THE CHANGE\n` : "";
      return auditPart(() => audit({
        evidence: `${stated}${label}${chunk}${consumers ? `\n\n${consumers}` : ""}`, ...(opts.task ? { task: opts.task } : {}),
        timeoutMs: PART_TIMEOUT_MS, signal: opts.signal, providerOverride,
      }), opts);
    });
    for (const result of await Promise.all(batch)) {
      if (result === null) {
        return { kind: "unreviewed", why: `the review could not run (the reviewing model did not answer, asked ${ASKS_PER_PART} times), so nothing checked the change` };
      }
      findings.push(...result);
    }
  }
  const callers = [...consumers.matchAll(/^- (.+)$/gm)].map(m => m[1]).join(", ");
  return { kind: "reviewed", findings, parts: chunks.length, callers };
}

/**
 * One part's findings, asked again when the model gives no answer: a slow spell
 * at the provider is not a review that cannot run (field-agent-7, 2026-12-13:
 * its first three parts timed out together, seconds after another branch's
 * 14-part review). Each new ask waits out the pause the classifier takes after
 * repeated no-answers (classify-with-llm.ts), which would refuse it at once.
 * Null after ASKS_PER_PART asks, or when the run is stopped.
 */
async function auditPart(ask: () => Promise<string[] | null>, opts: MergeReviewOptions): Promise<string[] | null> {
  for (let n = 1; ; n++) {
    const result = await ask();
    if (result !== null || n >= ASKS_PER_PART) return result;
    if (!await waitUnlessStopped(opts.askAgainAfterMs ?? BREAKER_COOLDOWN_MS, opts.signal)) return null;
  }
}

/** True after `ms`, false at once or as soon as `signal` stops the run. */
function waitUnlessStopped(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(false);
    const stop = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(true); }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

function changedFiles(diff: string): string[] {
  return [...diff.matchAll(/^diff --git a\/(.+?) b\//gm)].map(m => m[1]);
}

/**
 * The diff in parts of at most `room` characters: whole files together while
 * they fit, a file too big for one part by its hunks (each part repeating the
 * file's header), and a hunk too big for one part by lines.
 */
export function diffReviewParts(diff: string, room: number): string[] {
  const files = splitDiff(diff).map(f => f.text);
  const pieces = files.flatMap(file => (file.length <= room ? [file] : splitFile(file, room)));
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (current && current.length + piece.length > room) { chunks.push(current); current = ""; }
    current += piece;
  }
  if (current) chunks.push(current);
  return chunks;
}

function splitFile(file: string, room: number): string[] {
  const at = file.search(/^@@/m);
  const header = at > 0 ? file.slice(0, at) : "";
  const body = at > 0 ? file.slice(at) : file;
  const space = Math.max(room - header.length, 1_000);
  const hunks = body.split(/^(?=@@)/m).flatMap(hunk => (hunk.length <= space ? [hunk] : byLines(hunk, space)));
  const out: string[] = [];
  let current = "";
  for (const hunk of hunks) {
    if (current && current.length + hunk.length > space) { out.push(header + current); current = ""; }
    current += hunk;
  }
  if (current) out.push(header + current);
  return out;
}

function byLines(text: string, space: number): string[] {
  const out: string[] = [];
  let current = "";
  for (const line of text.split(/(?<=\n)/)) {
    if (current && current.length + line.length > space) { out.push(current); current = ""; }
    current += line.length > space ? line.slice(0, space) : line;
  }
  if (current) out.push(current);
  return out;
}

function parts(n: number): string {
  return n === 1 ? "one part" : `${n} parts`;
}

function findingsMessage(findings: string[], round: number): string {
  const rows = findings.map((f, i) => `  ${i + 1}. ${f}`).join("\n");
  return `Before your branch merges, a fresh-eyes review of your whole change (the diff only, not this conversation) found:\n\n${rows}\n\n`
    + `Fix each real problem now and commit. If one is a false alarm, change nothing for it and say why with a concrete pointer. `
    + `Your change is reviewed again when you finish (round ${round} of ${REVIEW_SEND_BACKS}); a problem still found after the last round keeps the branch from merging.`;
}

export interface CodeMergeChecks extends MergeReviewOptions {
  workRoot: string | null;
  opId: string;
  /** Owner's setting (Settings → Security → Review workers' code); the tests run either way. */
  review: boolean;
}

/**
 * Everything that decides whether a code worker's branch merges: the review,
 * then the harness's tests (merge-gate.ts) on the change as the review left
 * it. Kept: the branch and why, with the notes so far. Otherwise the notes to
 * put before the merge report (empty when neither had anything to check).
 *
 * What the work did to the project's own checks (loosened-checks.ts) is in the
 * notes either way, review on or off. It is read after the last review round,
 * so a fix the review asked for is in it, and it decides nothing.
 *
 * A project with no tests on the branch or on its base merges on the review
 * alone (owner decision, 2026-12-22): kept, every part handed out on a new
 * project stayed on a branch for its lead to bring in. Only that case, and
 * only when the review read the change and found nothing: with the review
 * off or not made, and for every other reason the tests did not run, the
 * branch is kept as before.
 */
export async function checkCodeMerge(agentId: string, checks: CodeMergeChecks): Promise<{ kept: KeptBranch } | { notes: string }> {
  const reviewed = checks.review ? await reviewWorkerBranch(agentId, checks) : null;
  const wt = activeWorktrees.get(agentId);
  let notes = wt && ownsWorktree(wt) ? loosenedChecksNote(await loosenedCheckFacts(wt.path, wt.baseBranch)) : "";
  const kept = (branch: KeptBranch) => ({ kept: notes ? { ...branch, notes } : branch });
  if (reviewed && !reviewed.merge) return kept(reviewed);
  const reviewPassed = reviewed !== null;
  if (reviewed?.merge) notes += `[${reviewed.note}]\n\n`;
  const { gateCodeMerge } = await import("./merge-gate.js");
  const tested = await gateCodeMerge(agentId, checks.workRoot, checks.opId, checks.signal);
  if (tested && !tested.merge) {
    if (!(tested.noTests && reviewPassed)) return kept(tested);
    notes += `[No test checked this work: ${tested.reason}. It merges on the review alone.]\n\n`;
  } else if (tested) notes += `[${tested.note}]\n\n`;
  return { notes };
}
