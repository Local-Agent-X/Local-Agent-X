const MAX_STDERR = 2000;

// Git warnings scale with the file count, not the failure count: a catch-up
// `add -A` over ~18k files emits one "LF will be replaced by CRLF" line each,
// megabytes of stderr (2026-07-23 live failure).
const WARNING_LINE = /^\s*(warning|hint):/i;

/**
 * Compress a failed git child into a message fit for the UI/log.
 *
 * Warnings are dropped first. Keeping them was what surfaced 2000 characters
 * of "LF will be replaced by CRLF" as the sync error while the real cause —
 * a 300s timeout kill, whose reason lives in `message`, not stderr — was
 * discarded (2026-09-23 live failure). What git prints on the way to failing
 * is never the failure.
 *
 * What survives is kept from the TAIL: when git itself fails it prints the
 * fatal last.
 */
export function formatGitError(e: { stderr?: string; message: string }, command?: string): string {
  const signal = (e.stderr ?? "")
    .split("\n")
    .filter(line => line.trim() && !WARNING_LINE.test(line))
    .join("\n")
    .trim();
  const detail = signal || e.message;
  const trimmed = detail.length > MAX_STDERR ? `… ${detail.slice(-MAX_STDERR)}` : detail;
  return command ? `git ${command}: ${trimmed}` : trimmed;
}

// ── Why a push failed ────────────────────────────────────────────────────
//
// A push can fail because the remote moved ahead (a real non-fast-forward) or
// because the remote never accepted the credential. Until 2026-09-29 the push
// catch told every failure the first story: "remote has commits this machine
// doesn't have … Hit Force Pull". A rejected token then sent the user to a
// button that runs the same git with the same dead credential and fails
// identically — a next step that cannot work (live failure, this station: a
// PAT expired and the UI reported a divergence three times over, with
// "remote: Invalid username or token" printed inside its own root-cause line).
//
// Auth is checked FIRST because it explains the rebase and merge failures too:
// when the fetch half of a pull cannot authenticate, the divergence is not
// known to have happened at all.
//
// The divergence is likewise told only when git said it: a connection dropped
// mid-push got the same "Hit Force Pull" while both sides were level
// (2026-12-22). A dropped connection says so, and any other failure is
// reported as git put it, with no advice.

/** How a git remote says "I did not accept this credential". Covers GitHub's
 *  PAT rejection, a credential with no push rights (403 / "Permission … 
 *  denied"), and the shape produced when nothing is supplied at all and
 *  GIT_TERMINAL_PROMPT=0 stops git from asking. */
const AUTH_REJECTION =
  /invalid username or token|authentication failed|could not read username|could not read password|terminal prompts disabled|password authentication is not supported|support for password authentication was removed|403 forbidden|permission to .+ denied|remote: invalid credentials/i;

/** Did any of these git failures come from the remote refusing the credential? */
export function isAuthRejection(...parts: Array<string | undefined>): boolean {
  return parts.some((p) => !!p && AUTH_REJECTION.test(p));
}

/** How git says the remote moved ahead of this machine. "[remote rejected]", a
 *  server refusing the content, is not that. */
const REMOTE_AHEAD = /\[rejected\]|non-fast-forward|fetch first|tip of your current branch is behind/i;

/** How git, curl and ssh say the remote was not reached, or was lost midway. */
const UNREACHABLE =
  /could not resolve (host|proxy)|failed to connect|could not connect|couldn't connect|connection (was )?(reset|refused|closed|aborted|timed out)|operation timed out|timeout was reached|recv failure|send failure|network is unreachable|no route to host|empty reply from server|remote end hung up|early eof|(ssl|tls|schannel).*(error|failed|handshake)|returned error: 5\d\d/i;

/** What the user is told when the token itself is the problem. Names the one
 *  action that can fix it, and rules out the button the old text pointed at. */
export const AUTH_REJECTION_MESSAGE =
  "[sync] the remote rejected this machine's credential — sync cannot push or pull until it is replaced. " +
  "The stored GITHUB_SYNC_TOKEN is expired, revoked, or lacks read/write access to the sync repo. " +
  "Fix it in Settings → Sync by pasting a token with Contents read+write on that repository. " +
  "Force Pull will not help: it runs the same git with the same credential. " +
  "Tokens are per-machine on purpose and never sync, so another machine still working says nothing about this one.";

/**
 * The message for a failed push. `rebaseErr` / `mergeErr` are the two recovery
 * attempts that ran before it, when they ran at all.
 */
export function pushFailureMessage(
  pushErr: string,
  rebaseErr?: string,
  mergeErr?: string,
): string {
  if (isAuthRejection(pushErr, rebaseErr, mergeErr)) {
    return `${AUTH_REJECTION_MESSAGE} Original git error: ${gitCause(pushErr)}`;
  }
  const reasons: string[] = [];
  if (rebaseErr) reasons.push(`rebase failed: ${gitCause(rebaseErr).slice(0, 300)}`);
  if (mergeErr) reasons.push(`merge fallback failed: ${gitCause(mergeErr).slice(0, 300)}`);
  const detail = reasons.length > 0 ? ` (root cause: ${reasons.join("; ")})` : "";
  const cause = `Original git error: ${gitCause(pushErr)}`;
  if (REMOTE_AHEAD.test(pushErr)) {
    return `[sync] push rejected — remote has commits this machine doesn't have${detail}. ` +
      `Hit Force Pull to integrate the remote state, then sync again. ${cause}`;
  }
  // The commit is made before the push, and push() sends whatever is unsent.
  const kept = "Your changes are saved on this computer and the next sync tries again.";
  if (UNREACHABLE.test(pushErr)) return `[sync] the connection to the remote failed. ${kept} ${cause}`;
  return `[sync] the upload failed${detail}. ${kept} ${cause}`;
}

/**
 * The line of a failed git command that says why. A pull prints the
 * fetch's "From https://…" first, and the error used to show only that line
 * for both of its attempts, so it never named the conflicting files
 * (2026-11-27). CONFLICT lines win, then the last error, fatal or refusal
 * line, then the last line.
 */
export function gitCause(s: string): string {
  // A fetch's own progress ("From <url>", "* branch main -> FETCH_HEAD") is never the cause.
  const lines = s.split("\n").map((l) => l.replace(/^git [\w-]+: /, "").trim()).filter((l) => l && !/^(From \S|\* branch )/.test(l));
  const conflicts = lines.filter((l) => /^CONFLICT\b/.test(l));
  if (conflicts.length > 0) {
    return conflicts.slice(0, 3).join("; ") + (conflicts.length > 3 ? `; and ${conflicts.length - 3} more` : "");
  }
  const cause = [...lines].reverse().find((l) => /^(error|fatal)\b/i.test(l) || /rejected|would be overwritten|not possible|unmerged|not concluded/i.test(l));
  return cause ?? lines[lines.length - 1] ?? "git printed nothing but fetch progress; the cause is in the server log";
}
