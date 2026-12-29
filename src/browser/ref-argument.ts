/**
 * The element number a browser call names, read one way by everything that
 * acts on it: the actions, the gates that judge what a call presses, and the
 * secret fill. A gate and an action that read it differently would ask about
 * one control and press another.
 *
 * Numbers are minted from 1 (observation.ts mintRefId), so a blank, zero or
 * negative one names no element: it is a field the model filled in because it
 * was there. Taken as given, `ref: 0` beside a good `selector` won over the
 * selector and failed with "Ref [0] not found".
 */

/** The number in `args.ref`; undefined when the call names none, NaN when what
 *  it gave is not a number (the action refuses that in words). */
export function refArgument(args: Record<string, unknown>): number | undefined {
  const given = args.ref;
  if (given === undefined || given === null || given === "") return undefined;
  const ref = Number(given);
  return ref < 1 ? undefined : ref;
}
