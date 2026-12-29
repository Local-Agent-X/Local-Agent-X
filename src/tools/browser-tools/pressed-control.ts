/**
 * The control a call would press, for the two gates that ask first about what it
 * is called (purchase-guard.ts, agent-gates.ts). The agent's words are not
 * enough: "click invoice 12" presses "Delete: invoice 12". So the control is
 * found by the search the press itself uses, on each browser, and judged as a
 * click by ref on it is; the words are judged as well.
 *
 * A name the snapshot cut may end in what the button does ("{a long title}
 * Delete"): of such a name the last words are read too, and count when they are
 * exactly a phrase the gate knows. Only on a plain button: on a tile, a row or a
 * link they are the end of a headline, or another button's words.
 *
 * A control that comes, or changes, after the gates looked is judged once more
 * right before it is pressed (browser/single-press.ts `whatChanged`), by the same
 * functions.
 */
import type { ControlFacts } from "../../browser/control-facts.js";
import { factsOfSelected } from "../../browser/selector-control.js";
import { parseKeyPress } from "../../browser/key-press.js";
import { pressingKey } from "../../browser/press-guard.js";
import { approvedAsNamed, NotPressed, sameName } from "../../browser/single-press.js";
import { actElement, actUnsure, parseActInstruction } from "./act-instruction.js";
import { cardName, visibleName } from "./card-name.js";
import { pressTargetOf, type PressTarget } from "./press-target.js";
import type { PageLook, SelectorLook } from "./unread-button.js";

/** Finds the control a click by these words takes, without pressing it; null
 *  when there is none or the page cannot say. */
export type TextLook = (words: string) => Promise<ControlFacts | null>;

/** The control a key would press: what has the focus, or its form's own button;
 *  null when that cannot be told. */
export type FocusLook = () => Promise<ControlFacts | null>;

/** What the gates ask the page with, beside the list of its controls. */
export interface PressReads { find: SelectorLook; take: TextLook; focus?: FocusLook }
export const NO_READS = { find: async () => null, take: async () => null, focus: async () => null } satisfies PressReads;

/** The control pressed by words, by an instruction or by a selector; null when
 *  it cannot be told, and for every other way. */
export async function pressedControl(target: PressTarget, look: PageLook, { find, take }: PressReads): Promise<ControlFacts | null> {
  switch (target.by) {
    case "text": return take(target.text);
    case "instruction": {
      const act = parseActInstruction(target.instruction, target.value);
      if (act.kind !== "click" || act.needles.length === 0) return null;
      const seen = await look();
      const unsure = actUnsure(act, seen);
      if (unsure) throw new NotPressed("unusable", unsure);
      return actElement(act, seen.currentRefs) ?? take(act.target);
    }
    case "selector": {
      const control = await find(target.selector);
      if (!control) return null;
      if ("text" in control) return take(control.text);
      return factsOfSelected(control);
    }
    default: return null;
  }
}

/** Whether a call clicks one control that can be named before it is pressed: not a
 *  key, page script, or an action that may only type. */
export function clicksOneControl(action: string, args: Record<string, unknown>): boolean {
  const target = pressTargetOf(action, args);
  if (!target) return false;
  if (target.by === "instruction") return parseActInstruction(target.instruction, target.value).kind === "click";
  return target.by === "text" || target.by === "selector" || (target.by === "ref" && !target.controlOnly);
}

/** Whether a call is a key that presses: Enter, Space, or one of them held with
 *  another that sends. */
export function pressesByKey(action: string, args: Record<string, unknown>): boolean {
  if (action !== "press") return false;
  try { return pressingKey(parseKeyPress(args.key)) !== null; } catch { return false; /* no key: the action refuses it, in words */ }
}

/** The control a call presses, by any of its ways; null for a key or page script,
 *  and when it cannot be told. */
export async function controlOfCall(action: string, args: Record<string, unknown>, look: PageLook, reads: PressReads): Promise<ControlFacts | null> {
  const target = pressTargetOf(action, args);
  if (!target) return null;
  if (target.by === "ref") return (await look()).currentRefs.find((r) => r.id === target.ref) ?? null;
  return pressedControl(target, look, reads);
}

/** Binds a yes to the control it is for. Read before the card is shown; the
 *  function that comes back is called when the yes is given. `money`: the card
 *  said that the press may pay. A key goes to whatever has focus, which may
 *  not be known here: `label` is what the card names. The yes is for this page alone. */
export async function bindYes(
  action: string, args: Record<string, unknown>, look: PageLook, reads: PressReads, money: boolean, { url, label }: { url: string; label: string },
): Promise<() => void> {
  const control = await controlOfCall(action, args, look, reads);
  if (control) return () => approvedAsNamed(control, false, money, { url });
  const target = pressTargetOf(action, args);
  if (pressesByKey(action, args)) {
    // The control the key would press, when that is the one the card names.
    const focused = await reads.focus?.();
    if (focused && [focused.name, cardName(focused.name)].some((name) => name !== "" && sameName(name, label))) return () => approvedAsNamed(focused, false, money, { url });
    return () => approvedAsNamed(money ? undefined : label, false, money, { url, byKey: true });
  }
  const act = target?.by === "instruction" ? parseActInstruction(target.instruction, target.value) : null;
  const words = target?.by === "text" ? target.text : act?.kind === "click" ? act.target : undefined;
  // What a selector finds is nothing with a name, as far as the page can say.
  return () => approvedAsNamed(words, target?.by !== "script", money, { url });
}

/** The control a press lands on by each of its names: a label's click is its field's or
 *  its button's, and a button may show one thing and be announced as another. */
export function facesOf(control: ControlFacts): ControlFacts[] {
  const lands = (control.pressed ?? []).filter((one) => one.weak !== "beside");
  return (lands.length > 0 ? lands : [control]).flatMap((one) => (one.shows ? [one, { ...one, name: one.shows, wholeName: undefined }] : [one]));
}

const LAST_WORDS_MAX = 8;

/** Whether the last words of a button's cut name are exactly what `phrase` matches. */
export function lastWords(control: ControlFacts, phrase: RegExp): boolean {
  if (!control.wholeName) return false;
  const words = visibleName(control.wholeName).replace(/[^\p{L}\p{N}]+$/u, "").split(" ");
  for (let n = 1; n <= Math.min(LAST_WORDS_MAX, words.length); n++) {
    const last = words.slice(-n).join(" ");
    if (phrase.exec(last)?.[0] === last) return true;
  }
  return false;
}

/** The two ends of a long name, as a card shows it when its end is what counts. */
export function bothEnds(name: string): string {
  const shown = visibleName(name);
  return cardName(`${shown.slice(0, 38)} … ${shown.slice(-38)}`);
}
