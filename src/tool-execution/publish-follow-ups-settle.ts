/**
 * What a publish does to the follow-ups earlier ones left, and the new ones it leaves
 * (inbox/publish-follow-ups.ts keeps them).
 *
 * A follow-up closed only when the user cleared it, so one whose fix shipped ten
 * minutes later still asked for them (the owner, 2027-01-01). It now closes on two
 * facts together:
 *
 *   the fix is in the code   the pre-publish review that runs anyway is given the open
 *                            ones and says which are gone, naming the code that shows
 *                            it. Kept against a commit only when the files it read are
 *                            that commit's, so a fix not committed yet is never taken
 *                            for one that was pushed.
 *   the fix is out           at every place the problem went. A branch: git's record of
 *                            the remote is at the commit found fixed. A deploy: that
 *                            same deploy ran from the fixed code and the call's exit
 *                            code is the deploy's own. `deploy | tail; echo done` ends
 *                            in 0 when the deploy failed, so it proves nothing.
 *
 * Anything short of both leaves it open, and the agent reads why. A deploy of code
 * that still has the problem adds its place, which is how a fix that is pushed but
 * not yet on the site stays open. A merged pull request and a release are not places
 * that can be checked from here: a finding only they shipped is the user's to clear.
 */
import type { FollowUpToCheck, PublishReview } from "../canonical-loop/public/publish-review.js";
import { inboxPublishFollowUps, publishFollowUpsOf, updatePublishFollowUps, type FollowUpChange, type OpenPublishFollowUp } from "../inbox/publish-follow-ups.js";
import { createLogger } from "../logger.js";
import type { ChangeSetPart, PublishPlace } from "../publish-review/change-set-types.js";
import { commitOf } from "../publish-review/git-queries.js";
import { branchPlaces, commitHolds, commitOnDisk, deployPlaces, descendsFrom, isBranchPlace, tipOf } from "../publish-review/went-out.js";
import { statusOf, withNote } from "../tools/result-helpers.js";
import type { ToolCallContext } from "./context.js";
import { repoFileOf, shipsFrom } from "./publish-outside-findings.js";

const logger = createLogger("tool-execution.publish-follow-ups");

/** The open follow-ups the review of a publish from this repository checks. */
export function followUpsToCheck(repoRoot: string | undefined): FollowUpToCheck[] {
  if (!repoRoot) return [];
  try {
    return publishFollowUpsOf(repoRoot).map(({ id, severity, location, problem, fix }) => ({ id, severity, location, problem, fix }));
  } catch (e) {
    logger.warn(`[follow-ups] not read: ${(e as Error).message}`);
    return [];
  }
}

/** The review's answer on each follow-up. FIXED counts only when the code it names is
 *  in the commit: a file git does not have is not in a push. */
async function answersOf(review: PublishReview, root: string, commit: string | null): Promise<Map<string, boolean>> {
  const answers = new Map<string, boolean>();
  for (const { id, fixed, evidence } of review.followUps ?? []) {
    answers.set(id, fixed && (commit === null || await commitHolds(root, commit, repoFileOf(root, evidence))));
  }
  return answers;
}

/** After the review, whatever becomes of the publish: a fix it found reads "Fixed, not
 *  published yet" even when the publish is then blocked or fails. */
export async function noteFixesFound(review: PublishReview): Promise<void> {
  const root = review.repoRoot;
  if (!root || !review.followUps?.length) return;
  try {
    const commit = await commitOnDisk(root);
    if (!commit) return;
    const answers = await answersOf(review, root, commit);
    updatePublishFollowUps([...answers].map(([id, fixed]) => ({ id, fixedAt: fixed ? commit : null })));
  } catch (e) {
    logger.warn(`[follow-ups] fixes not noted: ${(e as Error).message}`);
  }
}

/** What one call published, as far as it can be shown. */
interface Shipped {
  root: string;
  /** The checked-out commit, and the same only when the files on disk are its own. */
  head: string | null;
  commit: string | null;
  parts: readonly ChangeSetPart[];
  branches: PublishPlace[];
  /** Ids of the deploy destinations the call's exit code proves were reached. */
  reached: ReadonlySet<string>;
}

async function shippedBy(ctx: ToolCallContext, root: string): Promise<Shipped> {
  const parts = (ctx.publishParts ?? []).filter((p) => p.repoRoot === root);
  const exitedClean = ctx.result?.metadata?.exit_code === 0;
  return {
    root, parts,
    head: await commitOf(root, "HEAD"),
    commit: await commitOnDisk(root),
    branches: (await Promise.all(parts.map(branchPlaces))).flat(),
    reached: new Set(exitedClean ? parts.flatMap((p) => p.destinations ?? []).filter((d) => d.provenByExit).map((d) => d.id) : []),
  };
}

/** The deploys of this call that may send the file. */
const deploysOf = (shipped: Shipped, location: string): PublishPlace[] =>
  shipped.parts.filter((part) => shipsFrom(part, repoFileOf(shipped.root, location))).flatMap(deployPlaces);

async function changeFor(open: OpenPublishFollowUp, shipped: Shipped, answer: boolean | undefined): Promise<FollowUpChange & { unproven: PublishPlace[] }> {
  const { root, head, commit } = shipped;
  const fixedAt = commit && answer !== undefined ? (answer ? commit : null) : open.fixedAt ?? null;
  const fixedHere = answer ?? (commit !== null && fixedAt === commit);
  const deploys = deploysOf(shipped, open.location);
  const fixOutAt: string[] = [];
  const unproven: PublishPlace[] = [];
  for (const place of open.out) {
    if (isBranchPlace(place)) {
      const tip = await tipOf(root, place);
      // No record any more: the branch was deleted there.
      if (fixedAt && (tip === fixedAt || tip === null)) fixOutAt.push(place.id);
    } else if (fixedHere && deploys.some((d) => d.id === place.id)) {
      if (shipped.reached.has(place.id)) fixOutAt.push(place.id);
      else unproven.push(place);
    }
  }
  const carries = !fixedHere && head !== null && (open.foundAt === null || await descendsFrom(root, head, open.foundAt));
  return { id: open.id, fixedAt, fixOutAt, wentTo: carries ? [...shipped.branches, ...deploys] : [], unproven };
}

function noteOf(closed: number, unproven: PublishPlace[], uncommitted: boolean): string | null {
  const lines: string[] = [];
  if (closed > 0) lines.push(`${closed} follow-up${closed === 1 ? "" : "s"} in the user's inbox from earlier publishes closed: the fix is in the code and is out.`);
  if (unproven.length > 0) {
    lines.push(`This call's exit code does not show whether ${[...new Set(unproven.map((p) => p.label))].join(", ")} itself worked (its output is piped, or other commands follow it), so the follow-ups it fixes stay open in the user's inbox. Do not deploy again for that alone; next time run the deploy as the last command of its own call, unpiped.`);
  }
  if (uncommitted) lines.push("A follow-up reads as fixed on disk, but this repository has uncommitted changes, so it stays open until the fix is shown to be in what was pushed.");
  return lines.length ? `[publish follow-ups: ${lines.join(" ")}]` : null;
}

async function settle(ctx: ToolCallContext, review: PublishReview, root: string): Promise<void> {
  const open = publishFollowUpsOf(root);
  const left = review.findings.filter((f) => !f.fromKeyScan && !f.outside && (f.severity === "red" || f.severity === "amber"));
  if (open.length === 0 && left.length === 0) return;
  const shipped = await shippedBy(ctx, root);
  if (open.length > 0) {
    const answers = await answersOf(review, root, shipped.commit);
    const changes = await Promise.all(open.map((f) => changeFor(f, shipped, answers.get(f.id))));
    const closed = updatePublishFollowUps(changes);
    const uncommitted = shipped.commit === null && shipped.branches.length > 0 && [...answers.values()].includes(true);
    if (ctx.result) ctx.result = withNote(ctx.result, noteOf(closed, changes.flatMap((c) => c.unproven), uncommitted));
  }
  inboxPublishFollowUps({
    repoRoot: root, fingerprint: review.fingerprint, summary: review.summary, foundAt: shipped.head,
    findings: left.map((f) => ({ severity: f.severity, location: f.location, problem: f.problem, fix: f.fix, out: [...shipped.branches, ...deploysOf(shipped, f.location)] })),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
  });
}

/** After a publish ran: close what its fix reached, and keep the red and amber findings
 *  it shipped with in the user's inbox. Unattended runs too: that is where a finding is
 *  most easily lost. Yellow is minor, a key-scan finding was the user's own call on the
 *  card, and one in a file outside the deploy's folder is no follow-up of it: the push
 *  that sends that file reviews it. Never throws: the publish already ran. */
export async function settlePublishFollowUps(ctx: ToolCallContext): Promise<void> {
  const review = ctx.publishReview;
  if (!review?.repoRoot || !ctx.result || statusOf(ctx.result) !== "ok") return;
  try {
    await settle(ctx, review, review.repoRoot);
  } catch (e) {
    logger.warn(`[follow-ups] not settled: ${(e as Error).message}`);
  }
}
