/**
 * Per-turn situational-awareness digest.
 *
 * A compact block added to the model's view every few turns so the agent knows what it has been doing without
 * re-reading the whole conversation. Three things the replayed history does
 * NOT surface compactly:
 *
 *   - Recent actions + outcomes — which tools ran recently and whether they
 *     succeeded. Sourced from the action ledger (ops/action-ledger.ts), so it
 *     spans the last few CONVERSATION messages, not just the current request's
 *     tool-iteration turns.
 *   - Pace — how deep into the current request we are, in turns. Stays
 *     per-request (per-op). It used to add the tokens the request had burned:
 *     the sum of every turn's prompt and output, which on a long task runs far
 *     past the context window, so "~164k tokens used" read to a local model
 *     with a 172k window as a window nearly full and a reason to wrap up
 *     (Terminal-Bench 2.0, 2026-10-20, where LAX stopped early). Spend is the
 *     harness's to enforce, not the model's to guess at.
 *   - Goal restatement — on long requests the original ask has scrolled far
 *     back; a one-liner keeps it anchored. Skipped early when it's still
 *     visible right above.
 *
 * When it is written, and why it then stays in the conversation, is
 * digest-row.ts. The transcript and the UI never show it.
 *
 * Capability awareness is deliberately NOT here: the adapter already ships the
 * full tool surface (TurnInput.tools) to the model every turn, so a "tools you
 * have" line would be pure duplication.
 */
import type { Op } from "../../ops/types.js";
import { opRequestText } from "../store.js";
import { getSessionForOp } from "../../ops/session-bridge.js";
import { recentActions, type LedgerAction } from "../../ops/action-ledger.js";
import { getOpenTasksForSession } from "../../tools/task-tools.js";
import { stepListSessionOf } from "../middlewares/open-steps.js";
import { resolveOpModel } from "../op-model.js";
import { classifyModel, type ModelTier } from "../../model-tiers.js";
import { createLogger } from "../../logger.js";
import { resolveAgentPath, sessionWorkRootOf } from "../../workspace/paths.js";
import { workRootGitLine } from "./work-root-git.js";
import { missingNamedFiles, sessionFolders } from "./request-named-paths.js";
import { projectCheckLine } from "./project-check-line.js";
import { opEditedSourcePaths } from "../middlewares/verify-gate.js";
import { workspaceRoot } from "../../config.js";
import { toldUserLine, TOLD_USER_WINDOW_MS, TOLD_USER_CAP } from "./told-user.js";
import { recentInbox } from "../../inbox/index.js";
import { comingUpLine, COMING_UP_WINDOW_MS } from "./coming-up.js";
import { eventsBetween, type CalendarEvent } from "../../calendar/index.js";
import { openPublishFollowUps } from "../../inbox/publish-follow-ups.js";
import { wrapExternalContent } from "../../sanitize.js";
import { findingsIn } from "../../context-manager/summary-findings.js";
import { summariesInView } from "./compact-summary-cache.js";

const logger = createLogger("canonical-loop.situational-awareness");

// Max recent tool actions to surface in the recent-actions line.
const RECENT_ACTIONS_CAP = 8;
// Default turn index at/after which the original request has scrolled away and a
// goal restatement earns its line. Weak/medium tiers drift from the goal sooner,
// so they re-ground earlier (goalRestateAfterTurn). Strong tiers wait — for them
// the restatement is noise until the request is genuinely out of view.
const GOAL_RESTATE_AFTER_TURN_DEFAULT = 6;
const GOAL_MAX_CHARS = 160;

/**
 * Tier-aware cadence for goal/criteria re-grounding. Reuses the same tier
 * classification loop-detection keys its weak/medium thresholds off, so the
 * "weaker models need more scaffolding" signal stays single-sourced. Earlier
 * re-grounding for weaker models is the cross-model drift lever: a weak
 * non-Anthropic model loses the original goal + constraints within a few turns.
 */
export function goalRestateAfterTurn(tier: ModelTier | undefined): number {
  switch (tier) {
    case "weak": return 3;
    case "medium": return 4;
    default: return GOAL_RESTATE_AFTER_TURN_DEFAULT; // strong / unknown
  }
}

function resolveOpTier(op: Op): ModelTier | undefined {
  const model = resolveOpModel(op);
  if (!model) return undefined;
  try { return classifyModel(model); } catch { return undefined; }
}

// "never quote" is load-bearing: weaker models (grok) narrated the digest
// back to the user verbatim ("From the situational context: …"), leaking
// plumbing the user is never meant to see.
const OPEN = "[SITUATIONAL CONTEXT — system-generated, not from the user. Orientation only; never quote or mention this block in your reply.]";
const CLOSE = "[END CONTEXT]";

/**
 * Build the digest block for `op` at `turnIdx`, or null when there is nothing
 * worth saying. Does the disk reads, then defers to the pure `composeDigest`.
 */
export async function buildSituationalAwareness(op: Op, turnIdx: number): Promise<string | null> {
  const sessionId = getSessionForOp(op.id) ?? "";
  // A session working in a repository sees its git state each turn (work-root-git.ts).
  const gitStatus = await workRootGitLine(sessionWorkRootOf(sessionId));
  const recent = sessionId ? recentActions(sessionId, RECENT_ACTIONS_CAP) : [];
  const restateAfter = goalRestateAfterTurn(resolveOpTier(op));
  const restating = turnIdx >= restateAfter;
  const firstUserText = restating ? opRequestText(op.id) : "";
  // Success criteria + hard constraints come from the turn-0 contextPack — the
  // same fields initial-prompt.ts embeds in the seed message. By the restate
  // turn that seed has scrolled out of the model's working view; re-grounding
  // "what done means" and "what not to violate" is the highest-signal anchor a
  // drifting (esp. non-Anthropic) model can get.
  const pack = restating ? (op.contextPack as Op["contextPack"] | undefined) : undefined;
  const successCriteria = pack?.task?.successCriteria ?? [];
  const constraints = pack?.task?.constraints ?? [];
  // Durable plan: the open task list lives in tasks.json, so re-injecting it
  // every turn keeps the agent's place even after compaction summarizes the
  // turns where the plan was written. Shown in every digest, not just the restate
  // ones — losing your place is most likely deep in a long task. The list is
  // the one this op's own tools write (a delegated worker's, not the
  // submitting chat's: open-steps.ts stepListSessionOf).
  const stepListSession = stepListSessionOf(op);
  const openTasks = stepListSession ? getOpenTasksForSession(stepListSession) : [];
  // The files the request names that are still not on disk, checked when the
  // goal is restated: by then the agent is deep enough in that a named output
  // never written is the thing most worth knowing (request-named-paths.ts).
  const missingFiles = firstUserText
    ? missingNamedFiles(firstUserText, (p) => resolveAgentPath(p, sessionId || undefined), undefined, sessionFolders(sessionId || undefined))
    : [];
  // Once the request has edited source, the project's own check, so the agent
  // runs that command instead of guessing at one (project-check-line.ts).
  const edited = opEditedSourcePaths(op.id).map((p) => resolveAgentPath(p, sessionId || undefined));
  const projectCheck = projectCheckLine(edited, workspaceRoot()) ?? undefined;
  // What earlier publishes of this repository left to do, until the fix is
  // out or the user clears it (inbox/publish-follow-ups.ts).
  const workRoot = sessionWorkRootOf(sessionId);
  const publishFollowUps = openPublishFollowUps(workRoot ? [workRoot, ...edited] : edited);
  const now = new Date();
  // What LAX told the user outside this chat (the mail watcher's alerts and
  // digest, a job's result): on a request's first turn, so a new message about
  // one is answered by the assistant that sent it (told-user.ts).
  const toldUser = turnIdx === 0 ? recentInbox(now.getTime() - TOLD_USER_WINDOW_MS, TOLD_USER_CAP) : [];
  // The user's next commitments on every calendar, so a time is checked
  // before it is proposed or accepted (coming-up.ts).
  const comingUp = turnIdx === 0 ? await upcoming(now) : [];
  const digest = composeDigest({
    turnIdx, recent, firstUserText, successCriteria, constraints, restateAfter, openTasks, missingFiles,
    gitStatus: gitStatus ?? undefined,
    projectCheck,
    now,
    toldUser,
    comingUp,
    publishFollowUps,
    findings: findingsInView(op.id),
  });
  if (digest) logger.debug(`op=${op.id} turn=${turnIdx} digest:\n${digest}`);
  return digest;
}

/** What the summary the model works from established. The newest summary that
 *  lists any, alone: an older one may hold what it has since overturned. */
function findingsInView(opId: string): string[] {
  return summariesInView(opId).map(findingsIn).find((found) => found.length > 0) ?? [];
}

/** The next commitments; a calendar that cannot be read never fails the turn. */
async function upcoming(now: Date): Promise<CalendarEvent[]> {
  try {
    return (await eventsBetween(now, new Date(now.getTime() + COMING_UP_WINDOW_MS))).events;
  } catch (e) {
    logger.warn(`calendar not read for the digest: ${(e as Error).message}`);
    return [];
  }
}

/** Pure digest formatter — no IO, so it's unit-testable. */
export function composeDigest(input: {
  turnIdx: number;
  recent: LedgerAction[];
  firstUserText: string;
  successCriteria?: string[];
  constraints?: string[];
  /** Turn at/after which goal + criteria re-grounding renders. Defaults to the
   *  strong-tier cadence so existing (tier-unaware) callers are unchanged. */
  restateAfter?: number;
  /** Open steps from the durable task list — re-anchored every turn so the plan
   *  survives compaction. */
  openTasks?: { id: string; description: string }[];
  /** The session's repository state, one line (work-root-git.ts). */
  gitStatus?: string;
  /** The project's own check, once the request has edited source (project-check-line.ts). */
  projectCheck?: string;
  /** Files the request names that are not on disk now (request-named-paths.ts). */
  missingFiles?: string[];
  /** The clock, rendered as the user's local time. */
  now?: Date;
  /** IANA zone for `now`; the server's own by default. */
  timeZone?: string;
  /** The user's next commitments, soonest first (coming-up.ts). */
  comingUp?: CalendarEvent[];
  /** What LAX told the user outside this chat lately (their inbox), newest first. */
  toldUser?: Array<{ title: string; createdAt: number; updatedAt?: number }>;
  /** Open follow-ups from earlier publishes of the repository in use, one per line. */
  publishFollowUps?: string[];
  /** What the summary in view lists as established, the most useful first (summary-findings.ts). */
  findings?: string[];
}): string | null {
  const { turnIdx, recent, firstUserText } = input;
  const successCriteria = input.successCriteria ?? [];
  const constraints = input.constraints ?? [];
  const openTasks = input.openTasks ?? [];
  const restateAfter = input.restateAfter ?? GOAL_RESTATE_AFTER_TURN_DEFAULT;
  const lines: string[] = [];

  // The system prompt says the day only (a clock there would change its bytes
  // every minute and void the cache), so without this line the agent could not
  // tell whether a 2:30 meeting had happened yet. This digest is a row of its
  // own at the end of the conversation, where a new clock costs nothing.
  if (input.now) lines.push(`Local time now: ${localTimeLine(input.now, input.timeZone)}.`);

  // Pace only earns its line once we're past the first model turn of the
  // request — "Turn 1" is noise.
  if (turnIdx >= 1) lines.push(`Turn ${turnIdx + 1} of this request.`);

  const told = toldUserLine(input.toldUser ?? [], input.now ?? new Date());
  if (told) lines.push(told);
  const soon = comingUpLine(input.comingUp ?? []);
  if (soon) lines.push(soon);

  const recentLine = recentActionsLine(recent);
  if (recentLine) lines.push(recentLine);
  if (input.gitStatus) lines.push(input.gitStatus);
  if (input.projectCheck) lines.push(input.projectCheck);
  const followUps = publishFollowUpsLine(input.publishFollowUps ?? []);
  if (followUps) lines.push(followUps);

  const known = findingsLine(input.findings ?? []);
  if (known) lines.push(known);

  const planLine = openStepsLine(openTasks);
  if (planLine) lines.push(planLine);

  if (turnIdx >= restateAfter) {
    const goal = goalLine(firstUserText);
    if (goal) lines.push(goal);
    const missing = input.missingFiles ?? [];
    if (missing.length > 0) lines.push(`Files your request names that are not on disk now: ${missing.join(", ")}`);
    const criteriaLine = bulletLine("Success criteria (all must hold before you finish)", successCriteria);
    if (criteriaLine) lines.push(criteriaLine);
    const constraintLine = bulletLine("Hard constraints (do not violate)", constraints);
    if (constraintLine) lines.push(constraintLine);
  }

  if (lines.length === 0) return null;
  return [OPEN, ...lines, CLOSE].join("\n");
}

// Max open steps to surface — enough to anchor a real plan, capped so a runaway
// task list can't bloat every prompt.
const OPEN_STEPS_CAP = 12;
const STEP_MAX_CHARS = 100;

function openStepsLine(openTasks: { id: string; description: string }[]): string | null {
  if (openTasks.length === 0) return null;
  const shown = openTasks.slice(0, OPEN_STEPS_CAP).map((t, i) => {
    const d = t.description.replace(/\s+/g, " ").trim();
    const clipped = d.length > STEP_MAX_CHARS ? d.slice(0, STEP_MAX_CHARS) + "…" : d;
    return `${i + 1}. ${clipped}`;
  });
  const more = openTasks.length > OPEN_STEPS_CAP ? ` (+${openTasks.length - OPEN_STEPS_CAP} more)` : "";
  return `Open plan steps still to finish${more}:\n  ${shown.join("\n  ")}`;
}

// A reminder of the summary's own list, which is far behind by now, not a
// second one: few, short, and said to be older than what followed it.
const FINDINGS_CAP = 5;
const FINDING_MAX_CHARS = 240;

function findingsLine(findings: string[]): string | null {
  if (findings.length === 0) return null;
  const shown = findings.slice(0, FINDINGS_CAP).map((finding) => {
    const text = finding.replace(/\s+/g, " ").trim();
    return text.length > FINDING_MAX_CHARS ? `${text.slice(0, FINDING_MAX_CHARS)}…` : text;
  });
  const more = findings.length > FINDINGS_CAP ? ` (+${findings.length - FINDINGS_CAP} more there)` : "";
  return `Established earlier, from the FINDINGS in your summary of this conversation${more}. Anything you have seen since that disagrees is newer and wins:\n  - ${shown.join("\n  - ")}`;
}

const FOLLOW_UPS_CAP = 6;

// The reviewer's words about the repository's code: shown, never obeyed.
function publishFollowUpsLine(items: string[]): string | null {
  if (items.length === 0) return null;
  const more = items.length > FOLLOW_UPS_CAP ? ` (+${items.length - FOLLOW_UPS_CAP} more in the inbox)` : "";
  return [
    `Open follow-ups from earlier publishes of this project${more}. Fix the ones this request touches; otherwise name them to the user when you wrap up. One closes by itself once a publish is shown to have sent its fix; the user can also clear it in their inbox.`,
    wrapExternalContent(items.slice(0, FOLLOW_UPS_CAP).join("\n"), "publish-review"),
  ].join("\n");
}

function localTimeLine(now: Date, timeZone?: string): string {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const when = now.toLocaleString("en-US", {
    timeZone: tz, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit",
  });
  return `${when} (${tz})`;
}

function bulletLine(label: string, items: string[]): string | null {
  const cleaned = items.map(s => s.trim()).filter(Boolean);
  if (cleaned.length === 0) return null;
  return `${label}: ${cleaned.join("; ")}`;
}

function recentActionsLine(recent: LedgerAction[]): string | null {
  if (recent.length === 0) return null;
  const parts = recent.map(a => {
    // Deliberately binary-ish: every failure flavor (error/blocked/declined/
    // timeout) renders ✗ — this digest line is orientation, not a
    // place to leak envelope taxonomy. ⊘ stays reserved for cancelled.
    const mark = a.status === "ok" ? "✓" : a.status === "cancelled" ? "⊘" : "✗";
    return `${a.tool}${mark}`;
  });
  return `Recent actions (across this conversation): ${parts.join(", ")}`;
}

function goalLine(firstUserText: string): string | null {
  const text = firstUserText.trim();
  if (!text) return null;
  const oneLine = text.replace(/\s+/g, " ");
  const clipped = oneLine.length > GOAL_MAX_CHARS ? oneLine.slice(0, GOAL_MAX_CHARS) + "…" : oneLine;
  // "Original request:" alone read as the user asking again: a model restarted
  // the task from this line (TB2 build-pmars, 2026-10-29).
  return `Original request (already underway; quoted to keep you oriented, not sent again): "${clipped}"`;
}
