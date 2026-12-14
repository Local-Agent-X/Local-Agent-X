/**
 * A worker's claim that this machine refused a command, checked against its
 * own run.
 *
 * `chunk_report`'s machine_blocked halts a chunk for the build's lead or the
 * owner: no worker can change the machine. Taken on the worker's word, a
 * worker that misread a failure (its own test erroring, a typo in the
 * command) stopped the build for someone who could do nothing about it
 * (worker parity audit, 2026-12-13). The run's transcript says what happened:
 * a shell call that ran the command and came back refused by the harness
 * (its block record) or with this machine's refusal in its output
 * (caged-failure-notice.ts machineRefusalIn). A claim with such a call is
 * the machine's; one without is the worker's to check.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { machineRefusalIn } from "../../tools/caged-failure-notice.js";
import { sameCommand, shellCallsOf } from "./run-shell-calls.js";

export interface ClaimedRefusal { check: string; reason: string }

/** The claims a refused call in the run backs, and the ones none does. */
export function sortClaimedRefusals(
  claims: readonly ClaimedRefusal[],
  transcript: readonly ChatCompletionMessageParam[],
): { shown: ClaimedRefusal[]; unshown: ClaimedRefusal[] } {
  const refused = shellCallsOf(transcript).filter((c) => c.refused || machineRefusalIn(c.output)).map((c) => c.command);
  const shown: ClaimedRefusal[] = [];
  const unshown: ClaimedRefusal[] = [];
  for (const claim of claims) (refused.some((command) => sameCommand(command, claim.check)) ? shown : unshown).push(claim);
  return { shown, unshown };
}
