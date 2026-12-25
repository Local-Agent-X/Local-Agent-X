/**
 * What a chat is told about background commands a restart cut off.
 *
 * The commands a chat starts in the background end with the app
 * (tools/process-session.ts). Before this the chat heard nothing: after a
 * restart its status polls answered "no such session", and it worked out for
 * itself, from lock files and the process list, that two half-hour checks had
 * died twenty minutes in (2026-12-24). The record of what was running is
 * tools/process-ledger.ts; this is its wording, for the prompt of the chat's
 * next turn and for the row that stays in the conversation.
 *
 * Only what the app knows is stated: the command, its session, how long it
 * had run when that is on record, and that nothing started it again.
 */
import type { PendingNotification } from "./pending-notifications.js";

const COMMAND_CHARS = 200;

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/** "21 min", "40 s", "3 h 05 min". */
export function ranFor(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 90) return `${min} min`;
  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min`;
}

/** One cut-off command, as a line of either notice. */
export function cutOffLine(n: PendingNotification): string {
  const ran = n.cutOff?.ranMs !== undefined ? `, cut off after ${ranFor(n.cutOff.ranMs)}` : "";
  return `- \`${clip(n.task, COMMAND_CHARS)}\` (process session ${n.cutOff?.sessionId ?? "?"}${ran})`;
}

/** The body of the next turn's notice. */
export function formatCutOffCommands(items: readonly PendingNotification[]): string {
  const one = items.length === 1;
  return `Local Agent X stopped and started again while ${one ? "a background command" : `${items.length} background commands`} this chat started `
    + `${one ? "was" : "were"} still running. ${one ? "It" : "They"} did not finish, and nothing started ${one ? "it" : "them"} again.\n`
    + `- ${one ? "Its" : "Their"} result${one ? " does" : "s do"} not exist. If ${one ? "it is" : "one is"} still needed, run that command again.\n`
    + `- process_status on ${one ? "its session" : "one of these sessions"} gives the output it had printed, where that was recorded.\n`
    + `- If the user is waiting on ${one ? "it" : "one of them"}, say in one sentence that a restart cut it off and what you are doing about it.\n\n`
    + items.map(cutOffLine).join("\n");
}
