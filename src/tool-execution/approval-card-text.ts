/**
 * What an approval card says, in the words of the gate that is asking. A
 * card used to open with `Run command: "…"` cut at 150 characters: the user
 * was asked to approve text they could not read, and on a long command the
 * `rm -rf` the card warned about was in the part cut off (2026-10-31). Now:
 *
 *  - A shell ask carries its whole command, and the folder it runs in, as a
 *    typed preview (approval-preview.ts `kind: "shell"`); the card's line is
 *    the reason it is asking, not a second copy of the command.
 *  - An irreversible shell command's line says what it would do in plain
 *    words, read from the same parse the gate used (shell-delete-targets.ts
 *    for a delete: which paths, in which folder). The model that wrote the
 *    command never describes it; a description it wrote could say anything.
 *
 * Both card builders (require-approval.ts for the canonical path,
 * pre-dispatch.ts for the local dispatcher) read this one.
 */
import type { ActionPreview } from "../types.js";
import { previewShellCommand } from "../approval-preview.js";
import { shellCommandOf } from "../tool-registry.js";
import { shellDeletes, type ShellDelete } from "../security/layer/shell-delete-targets.js";
import { deleteLine } from "./delete-prefix.js";
import { shellTreeDeleteScope } from "./tree-delete-scope.js";
import { proofText } from "../security/layer/shell-proof-text.js";
import { argsLine } from "./approval-context.js";
import { strongerConsent, type Consent } from "../autonomy/agent-in-command.js";

/** The destructive reasons that are not deletes (approval-decision.ts
 *  DESTRUCTIVE_COMMAND_PATTERNS), each in plain words. A delete's words come
 *  from its parse instead. */
const PLAIN: Record<string, string> = {
  "git force-push": "Overwrites the branch's history on the remote; commits other people pushed there can be lost",
  "git delete remote branch": "Deletes a branch from the remote repository",
  "git reset --hard": "Throws away every uncommitted change in the repository",
  "git force-delete branch": "Deletes a branch whose commits may exist nowhere else",
  "git history rewrite": "Rewrites the repository's history",
  "dd to a raw device": "Writes raw data straight onto a disk, over whatever is there",
  "filesystem format": "Formats a disk, erasing everything on it",
};

const PROFILE_ASKS = "Your security profile asks before a command like this runs.";
const NAMED_TARGETS = 6;

/** "a", "a and b", "a, b and c": how a card names several things. */
export function andList(items: readonly string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function list(items: string[]): string {
  const shown = items.slice(0, NAMED_TARGETS).map((t) => `"${t}"`);
  if (items.length > NAMED_TARGETS) shown.push(`${items.length - NAMED_TARGETS} more`);
  return andList(shown);
}

function describeDelete(d: ShellDelete): string {
  const names = list(d.targets);
  const where = d.cwd === null ? " in a folder the command changes into" : d.cwd ? ` in ${d.cwd}` : "";
  if (d.verb === "git-clean") return `Deletes every untracked file under ${names}${where}`;
  if (d.verb === "find") return `Deletes the files find selects under ${names}${where}`;
  if (d.opaque) return `Deletes ${names} and whatever its options select${where}`;
  return `Permanently deletes ${names}${where}`;
}

/**
 * What an irreversible call would do, in plain words. A shell delete names
 * its targets and folder; another shell pattern has its sentence above; a
 * destructive tool keeps the reason the gate gave (its describeCall is the
 * card's line).
 */
export function destructiveExplanation(toolName: string, args: Record<string, unknown>, reason: string, cwd?: string): string {
  const command = shellCommandOf(toolName, args);
  if (command === undefined) return reason;
  const plain = PLAIN[reason];
  if (plain) return `${plain}.`;
  const read = proofText(command);
  const deletes = shellDeletes(deleteLine(read) ?? read, cwd).filter((d) => d.recursive || d.opaque);
  const what = deletes.length > 0 ? deletes.map(describeDelete).join("; ") : `Permanently deletes files (${reason})`;
  return `${what}. Deleted files do not go to the recycle bin.`;
}

export interface CardTextInput {
  toolName: string;
  args: Record<string, unknown>;
  sessionId?: string;
  /** The gate's reason the call is irreversible, or null. */
  destructive: string | null;
  policyReason?: string;
  /** The one-line call description (approval-context.ts). */
  line: string;
  /** A publish ask's review, already rendered (publish-review-text.ts). */
  review?: { context: string; preview: ActionPreview };
}

/** The card's line and, for a shell command, its preview. */
export function approvalCardText(input: CardTextInput): { context: string; preview?: ActionPreview } {
  const { toolName, args, destructive } = input;
  const scope = shellTreeDeleteScope(toolName, args, input.sessionId);
  const explanation = destructive === null ? undefined : destructiveExplanation(toolName, args, destructive, scope?.cwd);
  const headline = (tail: string) =>
    `⚠ Cannot be undone — ${explanation}${explanation === destructive ? "" : ` (${destructive})`} ${tail}`.trim();
  if (input.review) {
    return { context: destructive ? headline(input.review.context) : input.review.context, preview: input.review.preview };
  }
  const command = shellCommandOf(toolName, args);
  const preview = command === undefined ? undefined : previewShellCommand(command, scope?.cwd ?? "", explanation);
  const tail = preview ? "" : input.line;
  if (destructive) return { context: headline(tail), preview };
  // The gate's reason is the card's sentence: a "Policy approval required:"
  // label in front of it told the user nothing they could act on. A raw
  // `name: {json}` line after it repeats the args the card already lists,
  // cut mid-word at 80 characters (2026-11-10), so only a real description
  // of the call follows the reason.
  if (input.policyReason) {
    const after = tail === argsLine(toolName, args) ? "" : tail;
    return { context: `${asSentence(input.policyReason)} ${after}`.trim(), preview };
  }
  return { context: preview ? PROFILE_ASKS : input.line, preview };
}

/**
 * Put `reason` to the user on this call's card. Every ask-the-user gate adds
 * its reason here; reasons are whole sentences, so two read as two sentences,
 * and the same reason is never added twice (a hook rewrite re-screens).
 *
 * `buildRuns`: the question is one an autonomous build settles itself (its own
 * project's files, a suspicion about text it read), so a build worker's call
 * goes ahead where any other unattended run is refused. The owner's rule is
 * that as much as possible just runs in a build (Peter, 2026-11-28); what stays
 * his is money, stored secrets, what leaves the machine, and files that
 * control the machine or this app. One reason that is his makes the call his.
 *
 * `consent`: what the question asks the owner for (autonomy/agent-in-command.ts).
 * "secret" (a stored secret, or a value that looks like one or like personal
 * data leaving the machine) is refused under Agent in Command, "money" still
 * asks there, "action" is answered yes. The reason the mode answers least
 * freely decides the call.
 */
export function addApprovalReason(
  ctx: { policyApprovalReason?: string; approvalReasonsBuildRuns?: boolean; approvalReasonConsent?: Consent },
  reason: string, buildRuns = false, consent: Consent = "action",
): void {
  ctx.approvalReasonsBuildRuns = buildRuns && (ctx.policyApprovalReason ? ctx.approvalReasonsBuildRuns === true : true);
  ctx.approvalReasonConsent = strongerConsent(ctx.approvalReasonConsent, consent);
  const sentence = asSentence(reason);
  if (!ctx.policyApprovalReason) ctx.policyApprovalReason = sentence;
  else if (!ctx.policyApprovalReason.includes(sentence)) ctx.policyApprovalReason = `${asSentence(ctx.policyApprovalReason)} ${sentence}`;
}

function asSentence(text: string): string {
  return /[.?!]$/.test(text) ? text : `${text}.`;
}
