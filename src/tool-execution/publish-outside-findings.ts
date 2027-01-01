/**
 * Findings that may be no part of a deploy.
 *
 * Most deploy tools decide for themselves what they upload, so their review reads
 * everything the repository has that is not pushed yet (publish-review/
 * change-set.ts). A problem in another app of the same repository then stopped a
 * deploy that did not send it, and the agent was set to fix it first: one changed
 * email was held on a type's name in files of a different app (2027-01-01).
 *
 * One rule for every tool, from the one fact each of them has: the folder it runs
 * in, with any other the command names. A finding in a changed file outside them is marked. It is still shown,
 * and a red one still needs the user's yes (publish-review-gate.ts), but the agent
 * is not sent to change files for it. It says "may": a deploy can take in code
 * from a folder beside its own.
 *
 * Not marked, so handled as ever: a file under the folder; one that a push in the
 * same call sends; a location that is none of the changed files, which may be a
 * path written another way; any finding of a deploy that runs at the top of its
 * repository or names a place only the shell knows (ChangeSetPart.runsIn).
 */
import type { ChangeSet, ChangeSetPart } from "../publish-review/change-set-types.js";
import type { PublishReview, ReviewFinding } from "../canonical-loop/public/publish-review.js";

/** The file of a `path:line` as git names it in the repository. */
export function repoFileOf(repoRoot: string, location: string): string {
  const path = location.trim().replace(/^`|`$/g, "").replace(/(?::\d+(?:-\d+)?)+$/, "").replace(/\\/g, "/").replace(/^\.\//, "");
  const root = `${repoRoot.replace(/\\/g, "/").replace(/\/$/, "")}/`;
  return path.toLowerCase().startsWith(root.toLowerCase()) ? path.slice(root.length) : path;
}

/** May this publish send the file, by the folder it runs in or the files it names? */
export const shipsFrom = (part: ChangeSetPart, path: string): boolean =>
  part.only ? part.only.some((p) => path === p || path.startsWith(`${p.replace(/\/$/, "")}/`)) : !part.runsIn || [part.runsIn, ...(part.alsoFrom ?? [])].some((folder) => path.startsWith(`${folder}/`));

/** The finding, marked when every publish of the call that lists its file runs in
 *  a folder the file is outside of. */
export function outsideDeploy(finding: ReviewFinding, changeSet: ChangeSet): ReviewFinding {
  const listing = changeSet.parts.filter((part) => {
    const path = repoFileOf(part.repoRoot, finding.location);
    return part.files.some((f) => f.path === path);
  });
  const folder = listing[0]?.runsIn;
  if (!folder || listing.some((part) => shipsFrom(part, repoFileOf(part.repoRoot, finding.location)))) return finding;
  return { ...finding, outside: folder, problem: `${finding.problem} (This file is outside ${folder}, so it may not be part of this deploy.)` };
}

/** The review with each finding that may be no part of the deploy marked. */
export function withOutsideMarked(review: PublishReview, changeSet: ChangeSet): PublishReview {
  if (review.findings.length === 0 || !changeSet.parts.some((part) => part.runsIn)) return review;
  return { ...review, findings: review.findings.map((f) => outsideDeploy(f, changeSet)) };
}

/** The worst thing the agent is to fix before this ships: what the verdict rests
 *  on, less the findings that may be no part of it. A verdict worse than every
 *  finding listed stands as it is. */
export function toFixFirst(review: PublishReview): "red" | "amber" | null {
  const has = (severity: "red" | "amber", outside: boolean) => review.findings.some((f) => f.severity === severity && !!f.outside === outside);
  if (review.status === "RED" && (has("red", false) || !has("red", true))) return "red";
  if (review.status !== "RED" && review.status !== "AMBER") return null;
  return has("amber", false) || (review.status === "AMBER" && !has("amber", true)) ? "amber" : null;
}
