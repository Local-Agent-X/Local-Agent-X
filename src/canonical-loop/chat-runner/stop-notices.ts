// What the chat is told when an op stops short of finishing: the line that
// joins the transcript and the `stopped` event beside it, for each of the
// three stops (turn budget, wall clock, iteration checkpoint). The event pump
// decides when to deliver them.

import type { ServerEvent } from "../../types.js";

export interface StopNotice {
  /** Answer-stream text saying why it stopped and how to continue. */
  delta: string;
  stopped: Extract<ServerEvent, { type: "stopped" }>;
}

/** User-facing wording for a checkpoint that STOPPED. `stopReason` comes from
 *  canonical-loop/checkpoint-stop.ts; the turn-count phrasing is the fallback
 *  for an op that stopped without one (e.g. a relayed pre-upgrade event). */
function checkpointStopPhrase(
  stopReason: string | null,
  stopDetail: string | null,
  maxTurns: number | null,
): { line: string; short: string } {
  switch (stopReason) {
    case "dry-checkpoints":
      return {
        line: "I stopped here: the last stretch of work turned up nothing new, so continuing would just repeat it.",
        short: "Stopped — no new information in the last stretch.",
      };
    case "spend-ceiling":
      return {
        line: `I stopped here to stay inside your spend budget${stopDetail ? ` (${stopDetail})` : ""}. You can raise it in Settings.`,
        short: "Stopped — spend budget reached.",
      };
    case "token-ceiling":
      return {
        line: `I stopped here: this task used up the token budget allowed for it${stopDetail ? ` (${stopDetail})` : ""}. The work so far is saved.`,
        short: "Stopped — this task's token budget is spent.",
      };
    default:
      return maxTurns
        ? {
          line: `I reached the ${maxTurns}-iteration checkpoint.`,
          short: `Checkpoint reached after ${maxTurns} iterations.`,
        }
        : { line: "I reached the iteration checkpoint.", short: "Iteration checkpoint reached." };
  }
}

/** "2 hours", "45 minutes", "1 hour 30 minutes", "12 seconds" — for the
 *  wall-clock notice. */
function humanDuration(ms: number): string {
  if (ms < 60_000) {
    const s = Math.max(1, Math.round(ms / 1000));
    return `${s} second${s === 1 ? "" : "s"}`;
  }
  const totalMin = Math.round(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const hours = h > 0 ? `${h} hour${h === 1 ? "" : "s"}` : "";
  const mins = m > 0 ? `${m} minute${m === 1 ? "" : "s"}` : "";
  return [hours, mins].filter(Boolean).join(" ");
}

/** The notice for a `max_turns_exceeded` error. */
export function maxTurnsStopNotice(message: string): StopNotice {
  const maxTurns = message.match(/maxTurns=(\d+)/)?.[1];
  return {
    delta: maxTurns
      ? `\n\nI reached the ${maxTurns}-iteration checkpoint, so I stopped here instead of running forever. Say "continue" and I'll pick up from the work already done.`
      : `\n\nI reached the iteration checkpoint, so I stopped here instead of running forever. Say "continue" and I'll pick up from the work already done.`,
    stopped: {
      type: "stopped",
      reason: maxTurns
        ? `Paused at ${maxTurns} iterations. Say "continue" to keep going.`
        : `Paused at the iteration checkpoint. Say "continue" to keep going.`,
      debug: `max_turns_exceeded: ${message.slice(0, 240)}`,
      firedBy: "iteration-budget",
    },
  };
}

/** Where the user sets the chat's wall clock, by the names on the page (public/app.html). */
const TIME_LIMIT_SETTING = "Settings → AI & Models → Time limit per request";

/** The notice for a `deadline_exceeded` error. */
export function deadlineStopNotice(body: Record<string, unknown>, message: string): StopNotice {
  // The interactive wall-clock backstop. With no turn wall this is what
  // a user who walked away comes back to, so it must read like the
  // checkpoint notice — how long it ran, that the work is saved, how to
  // continue — not a raw maxWallTimeMs string. The op still ends
  // `failed` (learnedOutcome aborted); only the wording changes here.
  const elapsedMs = typeof body.elapsedMs === "number" ? body.elapsedMs : null;
  const ranFor = elapsedMs !== null ? ` after ${humanDuration(elapsedMs)}` : "";
  return {
    delta: `\n\nI stopped here${ranFor} — that's the time limit for a single request. The work so far is saved; say "continue" and I'll pick it up from there. You can change or turn off this limit in ${TIME_LIMIT_SETTING}.`,
    stopped: {
      type: "stopped",
      reason: `Stopped${ranFor} — time limit for one request reached. Say "continue" to keep going, or change the limit in ${TIME_LIMIT_SETTING}.`,
      debug: `deadline_exceeded: ${message.slice(0, 240)}`,
      firedBy: "wall-clock",
    },
  };
}

/** The notice for an `iteration_checkpoint` that stopped the op. */
export function checkpointStopNotice(body: Record<string, unknown>, maxTurns: number | null): StopNotice {
  const stopReason = typeof body.stopReason === "string" ? body.stopReason : null;
  const stopDetail = typeof body.stopDetail === "string" ? body.stopDetail : null;
  // Stopped. Name the real reason when the worker supplied one; the bare
  // count is only meaningful when nothing better is known.
  const because = checkpointStopPhrase(stopReason, stopDetail, maxTurns);
  return {
    delta: `\n\n${because.line} The work so far is saved; say "continue" and I'll pick it up from there.`,
    stopped: {
      type: "stopped",
      reason: `${because.short} Say "continue" to keep going.`,
      ...(stopDetail ? { debug: stopDetail.slice(0, 240) } : {}),
      firedBy: "iteration-budget",
    },
  };
}
