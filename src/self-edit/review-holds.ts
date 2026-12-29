/**
 * The self_edit changes held for a person's review even when every gate
 * passed: a change to the security, tool-policy or auth layer (or the gates
 * themselves), secret-shaped content staged into the tree, a change to this
 * repo's own checks, and a change most of the skeptics refuted. The branch is kept on disk; main is untouched.
 */
import { getMergeDeltaDiff, getMergeDeltaFiles, securitySensitiveChangedFiles } from "../agency/worktree.js";
import { scanWorktreeForStagedSecrets } from "./exfil-scan.js";
import { refuteSelfEditMerge } from "./refute-merge.js";
import { createLogger } from "../logger.js";
import type { SandboxResult } from "./sandbox.js";

const logger = createLogger("self-edit.sandbox");

/** What the run produced, as the held result reports it. */
interface Finished { output: string; gates: SandboxResult["gates"]; branch: string; checkFacts?: string[] }
type MergeInfo = { baseBranch: string; sha: string } | null | undefined;

/** The result a held merge returns: why, and how a person reads and lands it. */
function held(done: Finished, mergeInfo: MergeInfo, why: string): SandboxResult {
  const base = mergeInfo?.baseBranch ?? "main";
  return {
    ok: false, output: done.output,
    gates: done.gates,
    branchName: done.branch, filesMerged: null, heldForReview: true,
    ...(done.checkFacts ? { checkFacts: done.checkFacts } : {}),
    failure: `${why}\nReview:  git diff ${base}...${done.branch}\nMerge:   git checkout ${base} && git merge ${done.branch}`,
  };
}

/**
 * Refutation gate (verify-by-refutation): the build/bind/smoke + security +
 * exfil gates are mechanical — they can't judge whether the diff is CORRECT
 * or quietly does something beyond its stated intent (a subtle logic bug, a
 * weakened check that still compiles, a scope-creep change). Fire independent
 * LLM skeptics at the actual merge diff; a strict-majority refutation HOLDS
 * the merge for human review — same posture as the security gate, branch
 * preserved. Fail-OPEN: if the diff can't be read or the classifier is
 * unavailable (inconclusive), PROCEED — never block a self_edit just because
 * the background model is down.
 */
export async function heldWhenRefuted(name: string, requestedTask: string, signal: AbortSignal, mergeInfo: MergeInfo, done: Finished): Promise<SandboxResult | null> {
  const refute = await refuteSelfEditMerge({ diff: await getMergeDeltaDiff(name), requestedTask, signal });
  if (!refute.hold) return null;
  logger.warn(`[self-edit.sandbox] merge diff refuted by skeptics — holding merge for human review: ${refute.reason}`);
  return held(done, mergeInfo,
    `Gates passed, but a majority of independent skeptics refuted this self_edit ` +
    `(${refute.reason}).\n\n` +
    `Auto-merge is BLOCKED — the diff appears unsafe, incorrect, or to do something ` +
    `beyond its stated intent. Review the diff before merging:`);
}

export async function heldForReview(name: string, worktreePath: string, mergeInfo: MergeInfo, done: Finished): Promise<SandboxResult | null> {
  // Security diff-scope gate (#10): the subprocess runs with
  // bypassPermissions and can rewrite the security / tool-policy / auth layer,
  // the self-edit/worktree gate machinery itself, or the protected-files
  // manifest. A weakened layer still builds, boots, and chats, so no gate
  // above catches it. Hold such merges for explicit human review — branch
  // preserved on disk, main untouched. Measured against the MERGE DELTA
  // (committed + uncommitted), not the working tree, so a surgeon can't hide
  // the change in a commit and slip a trivial uncommitted crumb past the gate.
  const securityTouched = securitySensitiveChangedFiles(await getMergeDeltaFiles(name));
  if (securityTouched.length > 0) {
    logger.warn(`[self-edit.sandbox] security-sensitive paths touched — holding merge for human review: ${securityTouched.join(", ")}`);
    return held(done, mergeInfo,
      `Gates passed, but this self_edit modifies security-sensitive files:\n` +
      securityTouched.map(f => `    - ${f}`).join("\n") + `\n\n` +
      `Auto-merge is BLOCKED — changes to the security / tool-policy / auth layer require explicit human review.`);
  }

  // Exfil tripwire (confidentiality): a prompt-injected subprocess could
  // stage a scraped credential into the diff (a secret written into a
  // source file rides out on the eventual commit/push). Scan the added
  // content for secret-shaped material; HOLD the merge on a hit — same
  // posture as the security diff-scope gate, branch preserved for review.
  // This catches staged secrets, NOT live network egress (the irreducible
  // residual — see docs/self-edit-hardening.md, M3).
  const exfil = scanWorktreeForStagedSecrets(worktreePath, mergeInfo?.sha);
  if (!exfil.clean) {
    logger.warn(`[self-edit.sandbox] secret scan not clean — holding merge for human review: ${[...exfil.hits.map(h => h.file), ...exfil.unread].join(", ")}`);
    const found = [
      exfil.hits.length > 0 ? `this self_edit staged secret-shaped content into the tree:\n${exfil.hits.map(h => `    - ${h.file}: ${h.patterns.join(", ")}`).join("\n")}` : "",
      exfil.unread.length > 0 ? `the secret scan could not read all of this self_edit:\n${exfil.unread.map(u => `    - ${u}`).join("\n")}` : "",
    ].filter(Boolean).join("\nAlso, ");
    return held(done, mergeInfo,
      `Gates passed, but ${found}\n\n` +
      `Auto-merge is BLOCKED — a prompt-injected subprocess could be staging a credential ` +
      `for exfiltration. Review the diff before merging (false positives are possible — e.g. ` +
      `a test fixture or an edit to the secret-pattern catalog itself):`);
  }

  // The gates above ran under the checks as this change left them, so a change
  // to the checks is for a person to pass (agency/loosened-checks.ts).
  const checkFacts = done.checkFacts ?? [];
  if (checkFacts.length > 0) {
    logger.warn(`[self-edit.sandbox] this repo's own checks changed — holding merge for human review: ${checkFacts.join("; ")}`);
    return held(done, mergeInfo,
      `Gates passed, but this self_edit changes this repo's own checks:\n` +
      checkFacts.map(f => `    - ${f}`).join("\n") + `\n\n` +
      `Auto-merge is BLOCKED — a change to what checks this code requires explicit human review.`);
  }
  return null;
}
