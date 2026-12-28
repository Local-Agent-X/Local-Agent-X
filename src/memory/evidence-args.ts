/**
 * Which arguments of a memory save say what it rests on, not what it saves: the
 * quote of the user's words, on every tool the promotion gate covers. They are not
 * part of the save, so whoever judges, shows or compares one asks here and reads
 * it as the call without them: a malformed quote refuses nothing, a card shows what
 * will be saved, and the same save with another quote is the same save.
 */
import { savesToMemory } from "./promotion-gate.js";

type Args = Record<string, unknown>;

export function isEvidenceArg(toolName: string, arg: string): boolean {
  return (arg === "quote" || arg === "quotes") && savesToMemory(toolName);
}

/** The call's arguments without its evidence. */
export function withoutEvidence(toolName: string, args: Args): Args {
  return Object.fromEntries(Object.entries(args).filter(([arg]) => !isEvidenceArg(toolName, arg)));
}

/** withoutEvidence for arguments still in the JSON the model sent; any other
 *  tool's, and JSON that does not parse, as they came. */
export function withoutEvidenceJson(toolName: string, json: string): string {
  if (!savesToMemory(toolName)) return json;
  try {
    const args: unknown = JSON.parse(json);
    return args && typeof args === "object" && !Array.isArray(args) ? JSON.stringify(withoutEvidence(toolName, args as Args)) : json;
  } catch { return json; /* not readable as arguments: compared as sent */ }
}

/** The call without a quote that is none: `quote` that is not text, `quotes` that is
 *  neither a list nor text, which argument repair reads as a list. The same object
 *  when it has none of those: what a card listed is kept by it (tools/forget.ts). */
export function withoutUnusableEvidence(toolName: string, args: Args): Args {
  const usable = ([arg, value]: [string, unknown]): boolean =>
    !isEvidenceArg(toolName, arg) || typeof value === "string" || (arg === "quotes" && Array.isArray(value));
  const entries = Object.entries(args);
  return entries.every(usable) ? args : Object.fromEntries(entries.filter(usable));
}
