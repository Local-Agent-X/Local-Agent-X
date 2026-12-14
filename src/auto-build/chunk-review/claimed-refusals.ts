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
import { policyRowOf } from "../../tool-registry.js";
import { machineRefusalIn } from "../../tools/caged-failure-notice.js";

export interface ClaimedRefusal { check: string; reason: string }

const squash = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

/** The command a shell call ran, from its row's declared argument. */
function commandOf(name: string, rawArgs: string): string | null {
  const arg = policyRowOf(name)?.shellCommand?.arg;
  if (!arg) return null;
  try {
    const value = (JSON.parse(rawArgs) as Record<string, unknown>)[arg];
    return typeof value === "string" ? value : null;
  } catch { return null; }
}

/** The shell calls of a transcript that were refused, by the harness or by
 *  this machine, each with the command it ran. */
function refusedCommands(transcript: readonly ChatCompletionMessageParam[]): string[] {
  const commands = new Map<string, string>();
  const refused: string[] = [];
  for (const m of transcript) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const call of m.tool_calls) {
        if (call.type !== "function") continue;
        const command = commandOf(call.function.name, call.function.arguments);
        if (command) commands.set(call.id, command);
      }
    }
    if (m.role !== "tool") continue;
    const command = commands.get(m.tool_call_id);
    if (!command) continue;
    const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    if ((m as { _block?: unknown })._block !== undefined || machineRefusalIn(content)) refused.push(squash(command));
  }
  return refused;
}

/** The claims a refused call in the run backs, and the ones none does. */
export function sortClaimedRefusals(
  claims: readonly ClaimedRefusal[],
  transcript: readonly ChatCompletionMessageParam[],
): { shown: ClaimedRefusal[]; unshown: ClaimedRefusal[] } {
  const refused = refusedCommands(transcript);
  const shown: ClaimedRefusal[] = [];
  const unshown: ClaimedRefusal[] = [];
  for (const claim of claims) {
    const check = squash(claim.check);
    (check && refused.some((command) => command.includes(check) || check.includes(command)) ? shown : unshown).push(claim);
  }
  return { shown, unshown };
}
