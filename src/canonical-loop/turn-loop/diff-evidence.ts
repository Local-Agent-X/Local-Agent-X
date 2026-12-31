/**
 * Shared "what did this op actually change?" evidence collector for the
 * completion-gate audits (spec-audit.ts, regression-audit.ts). Extracted out
 * of spec-audit.ts so a second audit gate didn't have to fork this logic —
 * both gates need the identical answer to "show me the diff" and drift
 * between two copies is exactly the kind of thing that goes stale silently.
 *
 * Prefers `git diff HEAD` restricted to the edited paths (shows removals as
 * well as additions); when the project isn't a git repo, the diff errors, or
 * the work was already committed (empty diff), falls back to the final
 * contents of the first few edited files. Empty string → the caller's gate
 * stands down.
 */
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { gitLaunch } from "../../git-safety.js";
import { runCaged } from "../../tools/caged-spawn.js";
import { gitArgv, type ProgramArgv } from "../../tools/program-argv.js";
import { createLogger } from "../../logger.js";

const logger = createLogger("canonical-loop.diff-evidence");

/**
 * git in the agent's repository, under the shell cage like any command the
 * agent runs there, with every path and pattern its own argv entry so none is
 * ever shell syntax. The cage and its environment are this runner's own; the
 * flags and the check before it are gitLaunch's (git-safety.ts).
 * Stdout on a clean exit, null otherwise.
 */
export async function cagedGit(args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
  let argv: ProgramArgv;
  try { argv = gitArgv(gitLaunch(args, cwd).args); } catch (e) {
    logger.warn(`[diff-evidence] git ${args[0]} not run: ${(e as Error).message}`);
    return null;
  }
  const r = await runCaged(argv, { cwd, timeoutMs, signal });
  if (r.kind === "exit" && r.code === 0) return r.stdout;
  // `git grep` exits 1 for "no match", which is an answer, not a failure. Any
  // other failure is said once in the log: an audit that silently read
  // nothing looks exactly like one that found nothing.
  if (!(r.kind === "exit" && r.code === 1 && args[0] === "grep") && r.kind !== "abort") {
    const why = r.kind === "timeout" ? `timed out after ${r.durationMs} ms` : `exit ${r.code}: ${r.stderr.trim().slice(0, 300)}`;
    logger.warn(`[diff-evidence] git ${args[0]} in ${cwd} failed (${why})`);
  }
  return null;
}

const DIFF_TIMEOUT_MS = 20_000;
/** Paths handed to `git diff` / the contents fallback — beyond this a sweep is
 *  too wide for one audit context anyway; head of the list wins. */
const MAX_EVIDENCE_PATHS = 25;
const MAX_CONTENT_FILES = 3;

export function truncateHead(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const dropped = text.slice(limit).split("\n").length;
  return `${text.slice(0, limit)}\n… (truncated — ${dropped} more lines)`;
}

export async function collectDiffEvidence(
  absPaths: string[],
  evidenceLimit: number,
  signal?: AbortSignal,
): Promise<string> {
  const paths = absPaths.slice(0, MAX_EVIDENCE_PATHS);
  if (paths.length === 0) return "";
  try {
    // No external diff driver or textconv filter: either would show the audit
    // whatever text the repository's config chose instead of the change.
    const diff = (await cagedGit(
      ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...paths],
      dirname(paths[0]), DIFF_TIMEOUT_MS, signal,
    ))?.trim() ?? "";
    if (diff.length > 0) return truncateHead(diff, evidenceLimit);
  } catch {
    // fall through to contents
  }
  const perFile = Math.floor(evidenceLimit / MAX_CONTENT_FILES);
  const parts: string[] = [];
  for (const p of paths.slice(0, MAX_CONTENT_FILES)) {
    try {
      const text = readFileSync(p, "utf-8");
      parts.push(`===== FINAL CONTENT: ${basename(p)} =====\n${truncateHead(text, perFile)}`);
    } catch {
      continue; // deleted/unreadable — nothing to show for it
    }
  }
  return parts.join("\n\n");
}
