/**
 * What a call will run with, worked out from the string the model sent, for a
 * check that judges the call before the resolve phase has repaired it.
 */
import { coerceArgs, repairJson, repairMarkerKeys } from "./arg-repair.js";
import { withoutInternalArgs } from "./internal-args.js";

export type ArgSchema = Parameters<typeof repairMarkerKeys>[1];

/** The arguments the call will run with, not the string the model sent: the
 *  resolve phase's JSON repair and its drop of model-written `_` keys, then
 *  validateArgs' key and type repair, in that order. Reading the raw string hid
 *  `{"bash<|message|><atem:parameter name=\"command": "rm notes.md"}` from the
 *  card, and validateArgs then renamed the key and the file was deleted with no
 *  undo. The drop must come first because a marker key is renamed only when its
 *  clean name is free: a `_<|message|>command` decoy kept here took `command`,
 *  while the dispatcher dropped it and renamed the real rm. The one difference
 *  is a model-written `_raw`, which the dispatcher keeps to skip repair: dropping
 *  it here can only show the card more targets, never fewer. Arguments no
 *  repair can parse run nothing, so they delete nothing. */
export function dispatchedArgs(raw: string, schema: ArgSchema): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(raw || "{}"); } catch {
    const repaired = repairJson(raw);
    if (!repaired.ok) return {};
    parsed = repaired.value;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const modelArgs = withoutInternalArgs(parsed as Record<string, unknown>);
  return coerceArgs(repairMarkerKeys(modelArgs, schema).coerced, schema).coerced;
}
