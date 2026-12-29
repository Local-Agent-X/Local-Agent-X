/**
 * The owner's yes to a draft saved before a draft kept its reasons by kind
 * (`DeferredCallRecord.asks`, 2026-12). The draft still has the sentence they
 * read, and that says what they were shown:
 *   - a gate's own reason counts when its exact sentence is in what they read
 *     (owner-yes.ts `read`): the gates' sentences are the ones they wrote then;
 *   - a reason whose gate wrote no sentence counts by the line that gate's
 *     refusal always was, below, and the kind of action itself by the call,
 *     which the item showed.
 * Never a floor: no old draft carries a floor's fixed sentence, so the call is
 * put to them once more with it. What an old draft can't show is asked again.
 */
import { REASON_CHARS } from "../inbox/approvals.js";
import { clip } from "../inbox/producers.js";
import type { DeferredCallRecord } from "../inbox/types.js";
import type { AskKind, AskRecord } from "./owner-yes.js";

/** The refusals of that version, which no build writes any more. */
const OLD_LINES: ReadonlyArray<readonly [RegExp, readonly AskKind[]]> = [
  [/^BLOCKED \(unattended\): \S+ needs human approval under the active autonomy profile, /, ["irreversible"]],
  [/^BLOCKED \(unattended\): \S+ needs human approval because risky content cannot become durable memory /, ["memory-save"]],
  [/^BLOCKED \(unattended\): \S+ cannot execute in this \S+ context\. /, ["unattended-shell"]],
  [/^BLOCKED: handing [\w, ]+ to a command needs the user's yes under this profile, /, ["vault-secret"]],
  // Every other one is the question of a gate inside the tool itself.
  [/^(?!BLOCKED\b)/, ["tool-card"]],
];

/** What the owner was shown to say yes to, for owner-yes.ts yesTo. */
export function askedInOldDraft(call: DeferredCallRecord, shown: string): { asks: AskRecord[]; read: string } {
  const kinds = OLD_LINES.flatMap(([line, asked]) => (line.test(call.reason) ? asked : []));
  if (call.grant?.kind === "secret-destination") kinds.push("vault-secret");
  const read = clip(call.reason, REASON_CHARS);
  return { asks: kinds.map((kind) => ({ kind })), read: shown.includes(read) ? read : "" };
}
