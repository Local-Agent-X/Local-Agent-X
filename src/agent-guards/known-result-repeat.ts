// Known-result repeat: a read-only call (same tool, same arguments) made again
// later in the op that returns the same result it returned before. Exact-repeat
// (loop-detection.ts) only compares a call to the turn right before it, so a
// call repeated with other work in between reset its counter every time and
// was never named: qwen4 called browser read_console at steps 7, 11 and 29 of
// ice-spill, and Claude, Codex and Grok repeated navigate, tsc and read the
// same way (scoreboard 2026-12-11). Committing calls are out of scope here;
// stale-repeat.ts covers them.
//
// The answer is a message, never a block: the call already ran, and telling
// the model its result was the same as before is information it can act on.
//
// Out of scope by construction:
//   - status polls (process_status, op_wait, agent_status ...: rows with
//     liveState "poll" and risk "safe"). An unchanged answer there is the
//     normal state of something still running, not a reason to stop asking.
//   - shell commands that are plainly waiting (sleep, a retry loop, a probe of
//     a local server, a process or port listing, a log tail). The same error
//     from `curl localhost:3000/health` while a server boots is a poll too.
// Other shell commands stay in: a check re-run with nothing changed (Codex's
// tsc, three times on flag-removal-v2) is the repeat to name. Their message
// says so without calling the command unworkable.
//
// Bounded by construction: each key is named once, and an op gets at most
// MAX_MESSAGES of these. That is why it may ride on loop-detection's exemption
// from the shared nudge budget (turn-loop/nudge-budget.ts SELF_BOUNDED_GUARDS).

import { policyRowOf, shellCommandOf, hasCapability } from "../tool-registry.js";
import { parseToolArgs } from "./loop-progress.js";

/** Remembered call keys; the oldest is forgotten first. */
const KEY_MEMORY = 256;
/** Messages per op. Past this the model has been told the pattern enough. */
export const MAX_MESSAGES = 3;

export interface KnownResultState {
  /** call key -> result signature, the turn it was first seen, whether it was named */
  byKey: Map<string, { sig: string; turn: number; warned: boolean }>;
  /** Messages returned so far this op. */
  messages: number;
}

export function createKnownResultState(): KnownResultState {
  return { byKey: new Map(), messages: 0 };
}

/**
 * Spans that differ between two runs of the same call while the result does
 * not: timings, clock stamps and generated IDs. Nothing else is touched, so a
 * changed count (`[12] failed` -> `[11] failed`) or a changed payload of any
 * length is a different result. Snapshot element refs are deliberately NOT
 * stripped: a page re-snapshotted with re-minted refs reads as changed, which
 * at worst misses a repeat, never invents one.
 */
const TIMING_AND_ID_SPANS: Array<[RegExp, string]> = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>"],
  [/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<clock>"],
  [/duration_ms\s*=\s*\d+/g, "duration_ms=<n>"],
  [/\b\d+(?:\.\d+)?\s?ms\b/g, "<n>ms"],
  [/\b\d+\.\d+\s?s\b/g, "<n>s"],
  [/id="[0-9a-f]{8,}"/gi, "id=<hex>"],
];

/** The result as compared: status and content, timings and IDs stripped. */
export function resultSignature(content: string, status = "ok"): string {
  let s = content;
  for (const [re, sub] of TIMING_AND_ID_SPANS) s = s.replace(re, sub);
  return `${status}\u0000${s}`;
}

/** A status tool whose identical answer is how waiting looks. */
export function isStatusPoll(name: string): boolean {
  const row = policyRowOf(name);
  return row?.liveState === "poll" && row.risk === "safe";
}

// A shell command that is waiting on something rather than checking work.
const WAITING_SHELL_RE = new RegExp([
  String.raw`\bsleep\b`, String.raw`\bStart-Sleep\b`, String.raw`\btimeout\s+/t\b`,
  String.raw`\buntil\b`, String.raw`\bwhile\b`,
  String.raw`\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|http)\b[^\n]*\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])`,
  String.raw`\bnc\s+-z\b`, String.raw`\bTest-NetConnection\b`,
  String.raw`\b(?:ps|pgrep|tasklist|netstat|ss|lsof|Get-Process|Get-NetTCPConnection)\b`,
  // A following tail only: `tsc 2>&1 | tail -20` is a check, not a wait.
  String.raw`\btail\b[^\n|;&]*\s(?:-[a-zA-Z]*[fF][a-zA-Z]*|--follow)\b`, String.raw`\bGet-Content\b[^\n]*-Wait\b`,
  String.raw`\bdocker\s+(?:ps|logs|compose\s+ps)\b`, String.raw`\bkubectl\s+(?:get|rollout\s+status)\b`,
].join("|"), "i");

/** The command a shell call runs, or undefined for a call that is not shell. */
function shellCommand(call: { name: string; arguments: string }): string | undefined {
  if (!hasCapability(call.name, "shell") && policyRowOf(call.name)?.shellCommand === undefined) return undefined;
  const args = parseToolArgs(call.arguments);
  return args ? shellCommandOf(call.name, args) ?? "" : "";
}

/** Is this shell command waiting on something (a poll), not checking work? */
export function isWaitingShell(command: string): boolean {
  return WAITING_SHELL_RE.test(command);
}

/**
 * Record this turn's results and return what to tell the model, or null.
 * A key whose result changed is re-stamped (a poll that moves is not a
 * repeat). Each key is named once; after that the other guards own it.
 */
export function noteKnownResultRepeats(
  state: KnownResultState,
  calls: ReadonlyArray<{ name: string; arguments: string }>,
  results: ReadonlyArray<{ content: string; status?: string }>,
  turn: number,
  skip: (call: { name: string; arguments: string }) => boolean,
): string | null {
  const hits: Array<{ name: string; args: string; turn: number; shell: boolean }> = [];
  calls.forEach((call, i) => {
    const result = results[i];
    if (!result || skip(call) || isStatusPoll(call.name)) return;
    const command = shellCommand(call);
    if (command !== undefined && isWaitingShell(command)) return;
    const key = `${call.name}:${call.arguments}`;
    const sig = resultSignature(result.content, result.status);
    const prev = state.byKey.get(key);
    if (prev && prev.sig === sig && prev.turn !== turn) {
      if (!prev.warned) hits.push({ name: call.name, args: call.arguments, turn: prev.turn, shell: command !== undefined });
      prev.warned = true;
      return;
    }
    state.byKey.delete(key);
    state.byKey.set(key, { sig, turn, warned: false });
  });
  while (state.byKey.size > KEY_MEMORY) state.byKey.delete(state.byKey.keys().next().value!);
  if (hits.length === 0 || state.messages >= MAX_MESSAGES) return null;
  state.messages++;
  const lines = hits.map((h) => `- ${h.name} ${h.args.length > 120 ? `${h.args.slice(0, 117)}...` : h.args} (same result as step ${h.turn + 1})`);
  const head = "REPEATED CALL: these calls returned the same result they returned before (timings and IDs aside):\n"
    + lines.join("\n") + "\n";
  if (hits.every((h) => h.shell)) {
    return head
      + "Running the same command again without changing anything will print the same output. If you changed "
      + "something since and expected different output, the change did not reach what this command checks: look "
      + "at why. If you are waiting on something to finish or start, check on it with the tool made for that "
      + "(process_status, a log) instead of re-running. Otherwise use the output you already have.";
  }
  return head
    + "Sending them again with the same arguments will return it again. If that result is a refusal or an "
    + "error, the call cannot work here: use another tool or approach. If you changed "
    + "something since and expected a different result, either the change did not take effect or this call "
    + "cannot see it (a canvas drawing does not show in a page snapshot): check it another way. If you are "
    + "waiting on something, wait before asking again. Otherwise use the result you already have.";
}
