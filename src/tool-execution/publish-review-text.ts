/**
 * How a publish review reads — to the model (tool results), to the user (the
 * approval card's context line and its typed preview). Pure formatting.
 *
 * One rule runs through all of it: FAILED, UNKNOWN and EMPTY are never worded
 * as a pass. The model and the user are told plainly when nothing was reviewed.
 */
import type { ActionPreview } from "../types.js";
import type { PublishOperation } from "../publish-operation.js";
import type { PublishReview, ReviewFinding } from "../canonical-loop/public/publish-review.js";
import { toFixFirst } from "./publish-outside-findings.js";

function findingLine(f: ReviewFinding): string {
  return `- [${f.severity}] ${f.location}: ${f.problem} — ${f.why}. Fix: ${f.fix}`;
}

/** What to do about the findings that may be no part of the deploy. */
function outsideNote(review: PublishReview): string[] {
  const outside = review.findings.filter((f) => f.outside);
  if (outside.length === 0) return [];
  const red = outside.some((f) => f.severity === "red");
  return [`${outside.length} of these ${outside.length === 1 ? "is in a file" : "are in files"} outside ${outside[0].outside}, the folder this runs in, and may be no part of what ships. Change nothing for ${outside.length === 1 ? "it" : "them"} now; tell the user.${red ? " A red one is put to the user before this ships." : ""}`];
}

/** Is every red finding in a file that may be no part of the deploy? */
const redOnlyOutside = (review: PublishReview): boolean => review.status === "RED" && toFixFirst(review) !== "red";

function counts(findings: ReviewFinding[]): string {
  if (findings.length === 0) return "no findings";
  const by = (s: ReviewFinding["severity"]) => findings.filter((f) => f.severity === s).length;
  const parts = (["red", "amber", "yellow"] as const).filter((s) => by(s) > 0).map((s) => `${by(s)} ${s}`);
  return `${findings.length} finding${findings.length === 1 ? "" : "s"} (${parts.join(", ")})`;
}

/** One line: the status and what it covered. */
export function reviewHeadline(review: PublishReview): string {
  switch (review.status) {
    case "RED":
    case "AMBER":
    case "GREEN":
      return `${review.status} — ${counts(review.findings)} in ${review.summary}${review.cached ? " (verdict reused: the change set is identical)" : ""}`;
    case "FAILED":
      return `FAILED — ${review.reason ?? "no usable verdict"}. This publish was NOT reviewed.`;
    case "UNKNOWN":
      return `UNKNOWN — what would ship could not be determined, so NOTHING was reviewed: ${review.unknown.map((u) => `${u.label}: ${u.reason}`).join("; ")}`;
    case "EMPTY":
      return `nothing new would ship (${review.summary}); no review was needed`;
  }
}

const notReviewed = (review: PublishReview): string => review.unknown.map((u) => `${u.label} (${u.reason})`).join("; ");

function unknownTail(review: PublishReview): string {
  if (review.status === "UNKNOWN" || review.unknown.length === 0) return "";
  return `\nNot reviewed: ${notReviewed(review)}`;
}

/** A verdict that covers only part of the call: the rest could not be reviewed. */
const partlyReviewed = (review: PublishReview): boolean =>
  (review.status === "AMBER" || review.status === "GREEN") && review.unknown.length > 0;

/** The note the model reads on a publish that ran. */
export function reviewNoteForModel(review: PublishReview): string {
  const lines = [`[pre-publish review: ${reviewHeadline(review)}]`];
  for (const f of review.findings) lines.push(findingLine(f));
  lines.push(...outsideNote(review));
  if (review.status === "AMBER" && toFixFirst(review) === "amber") lines.push("Tell the user about the amber findings and offer to fix them. If this publish goes out, they stay in the user's inbox as follow-ups until a later publish is shown to have sent the fix, or the user clears them.");
  return lines.join("\n") + unknownTail(review);
}

/** A verdict the user must answer for in every profile: a red finding, no
 *  review at all, or a publish in the same call that could not be reviewed —
 *  otherwise one reviewable push in front would carry an unreviewable one out
 *  on the first push's verdict. Nothing ships over any of them without their
 *  explicit yes. */
export function needsOverride(review: PublishReview): boolean {
  return review.status === "RED" || review.status === "FAILED" || review.status === "UNKNOWN" || review.unknown.length > 0;
}

/**
 * Whether this publish waits for the user's yes before the profile decides it.
 * A call that only pushes to git needs one over a RED finding, or a push the
 * review refused as able to go somewhere or run something it cannot see (a
 * redirecting -c url.*.insteadOf, a custom --receive-pack): pushing is
 * routine work (the owner, 2026-10-26, after an unattended push the review could
 * not cover sat waiting for an approval nobody could give), so a push the review
 * could not cover goes out and the model reads that it went out unreviewed.
 * A deploy, package publish or release still needs a yes for anything unreviewed.
 */
export function needsUserYes(review: PublishReview, ops: readonly PublishOperation[]): boolean {
  if (ops.length > 0 && ops.every((op) => op.kind === "git-push")) return review.status === "RED" || review.unknown.some((u) => u.unsafe);
  return needsOverride(review);
}

export type StopReason = "unattended" | "declined" | "unanswered" | "no-channel";

/** What the model reads when the review stopped the publish: a RED verdict, a
 *  review that could not run, or a publish in the call that could not be
 *  reviewed, and the user did not override it. */
export function stopText(op: PublishOperation, review: PublishReview, how: StopReason): string {
  const anyway = review.status === "RED" ? "publish anyway" : "publish unreviewed";
  const why = how === "declined"
    ? `The user saw this and chose not to ${anyway}.`
    : how === "unanswered"
      ? `The user was asked whether to ${anyway} and did not answer.`
      : how === "no-channel"
        ? "Nobody can be asked to override it on this dispatch."
        : "This is an unattended run, so nobody can override it.";
  if (partlyReviewed(review)) {
    return [
      `NOT RUN: this ${op.tool} call was stopped because part of what it publishes could not be reviewed: ${notReviewed(review)}. ${why}`,
      `The rest was reviewed: ${reviewHeadline(review)}`,
      ...review.findings.map(findingLine),
      "Nothing ships unreviewed without the user's explicit approval. Fix what stopped that part's review, or publish the reviewed part on its own, or tell the user what happened and let them decide. Do not publish by another route.",
    ].join("\n");
  }
  if (review.status !== "RED") {
    return [
      `NOT RUN: ${op.label} was stopped because the pre-publish review could not run (${reviewHeadline(review)}). ${why}`,
      "Nothing ships unreviewed without the user's explicit approval. Fix what stopped the review (a repository or remote git cannot reach, a review that timed out) and publish again, or tell the user what happened and let them decide. Do not publish by another route.",
    ].join("\n");
  }
  return [
    `NOT RUN: ${op.label} was stopped by the pre-publish review (verdict RED). ${why}`,
    `Reviewed: ${review.summary}`,
    "Findings:",
    ...review.findings.map(findingLine),
    ...outsideNote(review),
    redOnlyOutside(review)
      ? "Only the user can decide that it ships. Do not publish by another route, and tell the user what was found."
      : `Fix every ${review.findings.some((f) => f.outside) ? "other " : ""}red finding, commit, and publish again — the changed diff gets a fresh review. Do not publish by another route, and tell the user what was found.`,
  ].join("\n") + unknownTail(review);
}

/** What the model reads when an AMBER review holds the first publish of a
 *  request (publish-review-gate.ts holdsForAmber): fix first, then publish once. */
export function amberHoldText(op: PublishOperation, review: PublishReview): string {
  return [
    `NOT RUN YET: the pre-publish review of ${op.label} found problems worth fixing before they ship (${reviewHeadline(review)}).`,
    ...review.findings.map(findingLine),
    ...outsideNote(review),
    "Fix the amber findings that are real (for one that is not, say why in your reply), commit, and publish again. " +
      "That next publish goes out with whatever its review finds and you report those findings to the user; do not start another fix round on them unless the user asks.",
  ].join("\n") + unknownTail(review);
}

/** A RED publish sent back to the agent to fix (publish-review-gate.ts
 *  redFixRound): what was found, and what happens after the fix. */
export function redFixText(op: PublishOperation, review: PublishReview, round: number, rounds: number): string {
  return [
    `NOT RUN: the pre-publish review of ${op.label} found problems that must be fixed before it ships (${reviewHeadline(review)}). Fix round ${round} of ${rounds}.`,
    ...review.findings.map(findingLine),
    ...outsideNote(review),
    "Fix every red finding (and the amber ones that are real), commit, and publish again: the fixed change gets a fresh review. " +
      `A review that is still red after round ${rounds} goes to the user to decide. ` +
      "If you believe a red finding is wrong, publish the same change again and say why in your reply: the user decides on it.",
  ].join("\n") + unknownTail(review);
}

/** A commit review's minor findings, apart from the ones that hold it. They are
 *  the user's to act on: a local model handed one as a thing to fix narrowed an
 *  image policy on the reviewer's word that no other host was in use, and the
 *  app shows images from stored addresses (2026-12-22). */
function minorNotes(review: PublishReview): string[] {
  const minor = review.findings.filter((f) => f.severity === "yellow");
  if (minor.length === 0) return [];
  return ["Minor notes from the review, which hold nothing. Pass them on to the user and change nothing for them unless the user asks:", ...minor.map(findingLine)];
}

/** What the model reads when the review of a commit holds it
 *  (commit-review-gate.ts): what was found, and that the next commit runs. */
export function commitHoldText(review: PublishReview): string {
  return [
    `NOT RUN YET: a reviewer read this commit before it was made and found problems (${reviewHeadline(review)}).`,
    ...review.findings.filter((f) => f.severity !== "yellow").map(findingLine),
    "Fix the findings above that are real, then commit again: that commit runs without another review. " +
      "For a finding you have checked and found wrong, change nothing and say why in your reply. Tell the user what the review found.",
    ...minorNotes(review),
  ].join("\n");
}

/** The note on a commit that ran after its review held nothing back. */
export function commitReviewNote(review: PublishReview): string {
  return [`[commit review: ${reviewHeadline(review)}]`, ...minorNotes(review)].join("\n");
}

/** Nothing in the call is known to be a publish: every part of it is a command
 *  the publish table does not know. The card says that, not "deploy". */
const onlyUnrecognized = (review: PublishReview): boolean =>
  review.status === "UNKNOWN" && review.unknown.length > 0 && review.unknown.every((u) => u.unrecognized);

/** The word on the override button: what the user is overriding — a red
 *  finding ("Push anyway") or the absence of a review ("Push unreviewed"). */
export function overrideLabel(op: PublishOperation, review: PublishReview): string {
  if (onlyUnrecognized(review)) return "Run it anyway";
  const how = review.status === "RED" ? "anyway" : "unreviewed";
  switch (op.kind) {
    case "git-push": return `Push ${how}`;
    case "deploy": return `Deploy ${how}`;
    case "package-publish": return `Publish ${how}`;
    case "release": return op.label.startsWith("gh pr merge") ? `Merge ${how}` : `Release ${how}`;
  }
}

/** The card's context line. */
export function reviewCardContext(op: PublishOperation, review: PublishReview, base: string): string {
  if (redOnlyOutside(review)) {
    const folder = review.findings.find((f) => f.outside)?.outside;
    return `⚠ The pre-publish review found problems, but only in files outside ${folder}, the folder ${op.label} runs in, so they may not be part of it. "${overrideLabel(op, review)}" ships it and is recorded. ${review.summary}`;
  }
  if (review.status === "RED") {
    return `⛔ The pre-publish review found problems that should block ${op.label}. "${overrideLabel(op, review)}" overrides it and is recorded. ${review.summary}`;
  }
  if (partlyReviewed(review)) {
    return `⚠ Part of what this call publishes was not reviewed: ${notReviewed(review)}. The rest: ${reviewHeadline(review)}. "${overrideLabel(op, review)}" runs all of it, the unreviewed part included, and is recorded.`;
  }
  if (onlyUnrecognized(review)) {
    return `⚠ Local Agent X does not recognize this command, so it cannot tell whether it publishes anything: ${notReviewed(review)}. "${overrideLabel(op, review)}" runs it without a review and is recorded.`;
  }
  if (needsOverride(review)) {
    return `⚠ Nothing was reviewed: ${reviewHeadline(review)}. "${overrideLabel(op, review)}" sends ${op.label} without a review and is recorded.`;
  }
  return `Pre-publish review: ${reviewHeadline(review)}. ${base}`.trim();
}

/** The typed card preview (public/js renders it). */
export function reviewPreview(op: PublishOperation, review: PublishReview): ActionPreview {
  return {
    kind: "publish-review",
    status: review.status,
    command: op.command ?? op.label,
    summary: review.summary,
    findings: review.findings,
    ...(review.reason ? { reason: review.reason } : {}),
    ...(review.unknown.length ? { unknown: review.unknown } : {}),
    ...(needsOverride(review) ? { overrideLabel: overrideLabel(op, review) } : {}),
  };
}
