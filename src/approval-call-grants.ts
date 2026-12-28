/**
 * One-shot grants: the user's yes to ONE exact call, given away from the
 * call's own card (the inbox's Approve on a call an unattended run parked,
 * src/inbox/approvals.ts). The ApprovalManager holds them beside its other
 * approval state, so there is one approval store. The first gate that would
 * otherwise park, refuse or prompt for that exact call consumes it
 * (tool-execution/deferred-call.ts `takeOwnerYes`, and
 * `requestApprovalDetailed` for any card raised for it), alwaysAsk ones
 * included: the user approved that exact call. It answers only the reasons the
 * user was shown (owner-yes.ts OwnerYes); a gate that asks for more asks
 * them again. The giver revokes the grant once its dispatch returns, so a grant
 * no gate needed never outlives it.
 *
 * Keyed by `exactKey` over the model's arguments only: the dispatcher adds
 * `_`-prefixed keys of its own (`_sessionId`, ...) that the parked record
 * never carried.
 */

import { exactKey } from "./approval-decision.js";
import { yesCovers, yesForCall, type AskRecord, type OwnerYes } from "./tool-execution/owner-yes.js";

function keyOf(sessionId: string, toolName: string, args: Record<string, unknown>): string {
  const modelArgs = Object.fromEntries(Object.entries(args).filter(([name]) => !name.startsWith("_")));
  return exactKey(sessionId, toolName, modelArgs);
}

export class CallGrants {
  private grants = new Map<string, OwnerYes>();

  /** Hold the user's yes for one run of this exact call in this session. */
  grant(sessionId: string, toolName: string, args: Record<string, unknown>, given: OwnerYes): void {
    this.grants.set(keyOf(sessionId, toolName, args), given);
  }

  /** Whether the user's yes to this exact call is held, unused. */
  holds(sessionId: string, toolName: string, args: Record<string, unknown>): boolean {
    return this.grants.has(keyOf(sessionId, toolName, args));
  }

  /** Consume the yes to this exact call, made for tool call `call`, if one is
   *  held that answers all of `asks`. */
  take(sessionId: string, toolName: string, args: Record<string, unknown>, call: string, asks: readonly AskRecord[] = []): OwnerYes | null {
    const key = keyOf(sessionId, toolName, args);
    const held = this.grants.get(key);
    if (!held || !yesCovers(held, asks, undefined)) return null;
    this.grants.delete(key);
    return yesForCall(held, call);
  }

  /** Drop a grant whether or not it was consumed. */
  revoke(id: string): void {
    for (const [key, held] of this.grants) if (held.id === id) this.grants.delete(key);
  }

  size(): number { return this.grants.size; }
}
