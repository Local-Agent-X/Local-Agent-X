/**
 * The self_edit changes held for a person's review even when every gate
 * passed: a change to the security, tool-policy or auth layer (or the gates
 * themselves), and secret-shaped content staged into the tree. The branch is
 * kept on disk; main is untouched.
 */
import { getMergeDeltaFiles, securitySensitiveChangedFiles } from "../agency/worktree.js";
import { scanWorktreeForStagedSecrets } from "./exfil-scan.js";
import { createLogger } from "../logger.js";
import type { SandboxResult } from "./sandbox.js";

const logger = createLogger("self-edit.sandbox");

/** What the run produced, as the held result reports it. */
interface Finished { output: string; gates: SandboxResult["gates"]; branch: string }

export async function heldForReview(name: string, worktreePath: string, mergeInfo: { baseBranch: string; sha: string } | null | undefined, done: Finished): Promise<SandboxResult | null> {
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
    const base = mergeInfo?.baseBranch ?? "main";
    return {
      ok: false, output: done.output,
      gates: done.gates,
      branchName: done.branch, filesMerged: null, heldForReview: true,
      failure:
        `Gates passed, but this self_edit modifies security-sensitive files:\n` +
        securityTouched.map(f => `    - ${f}`).join("\n") + `\n\n` +
        `Auto-merge is BLOCKED — changes to the security / tool-policy / auth layer require explicit human review.\n` +
        `Review:  git diff ${base}...${done.branch}\n` +
        `Merge:   git checkout ${base} && git merge ${done.branch}`,
    };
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
    const base = mergeInfo?.baseBranch ?? "main";
    return {
      ok: false, output: done.output,
      gates: done.gates,
      branchName: done.branch, filesMerged: null, heldForReview: true,
      failure:
        `Gates passed, but ${found}\n\n` +
        `Auto-merge is BLOCKED — a prompt-injected subprocess could be staging a credential ` +
        `for exfiltration. Review the diff before merging (false positives are possible — e.g. ` +
        `a test fixture or an edit to the secret-pattern catalog itself):\n` +
        `Review:  git diff ${base}...${done.branch}\n` +
        `Merge:   git checkout ${base} && git merge ${done.branch}`,
    };
  }
  return null;
}
