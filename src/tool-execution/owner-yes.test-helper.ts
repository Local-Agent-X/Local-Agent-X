/** The user's yes to a tool call, for a test of a gate that reads one: given to
 *  a question that asked for `kinds` and said all of it. `call` when the test
 *  stamps a tool-call id. */
import { ASK_KINDS, FLOOR_LINES, yesTo, type AskKind, type AskRecord, type OwnerYes } from "./owner-yes.js";

export function ownerYes(kinds: ReadonlyArray<AskKind | AskRecord>, call = "tc-1", id = "grant-1"): OwnerYes {
  const asks = kinds.map((kind) => (typeof kind === "string" ? { kind } : kind));
  return yesTo({ id, call, asks }, Object.values(FLOOR_LINES).join(" "));
}

/** A yes to a question that asked for everything but `kind`. */
export function ownerYesWithout(kind: AskKind, call = "tc-1"): OwnerYes {
  return ownerYes((Object.keys(ASK_KINDS) as AskKind[]).filter((one) => one !== kind), call);
}
