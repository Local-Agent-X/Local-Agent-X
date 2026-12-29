/**
 * A button the app cannot read, on a page that takes card payment.
 *
 * purchase-guard.ts knows an order button by its English name. On a shop in
 * another language it knows none, so a press there is judged by three facts of
 * the page instead: it takes card details (browser/page-facts.ts), the call
 * presses a control (press-target.ts), and that control's name cannot be read.
 * No word of any language is looked up here.
 *
 * "Cannot be read" is a letter of a script other than Latin, on any page, or a
 * name in Latin letters in a document declaring a language that is not English
 * (a frame's control goes by the frame's own). With no declared language a
 * Latin name is judged as English.
 *
 * When the page's facts are UNKNOWN (the scan failed twice in one look), a name
 * in another script still asks and the card says the page could not be checked.
 * A Latin name does not: with no language to go by it would put a card on every
 * button of an English page.
 *
 * Not covered: page script (`evaluate`), which names no control. Chromium
 * refuses a script that changes the page; Firefox and WebKit go by its spelling
 * (browser/inspect-script.ts). Nor a control with no name at all.
 */
import type { ControlFacts } from "../../browser/control-facts.js";
import type { BrowserObservation, DurableRef } from "../../browser/observation-types.js";
import type { PageFacts } from "../../browser/page-facts.js";
import type { SelectorAnswer } from "../../browser/selector-control.js";
import { actElement, parseActInstruction } from "./act-instruction.js";
import { visibleName } from "./card-name.js";
import { isPressed, pressTargetOf } from "./press-target.js";

export type PageLook = () => Promise<Pick<BrowserObservation, "currentRefs" | "page" | "wasListed">>;
/** Asks the page which control a selector finds (browser/selector-control.ts). */
export type SelectorLook = (selector: string) => Promise<SelectorAnswer>;

export interface UnreadPress {
  /** The button's name; the selector when the page cannot say what it finds. */
  label: string;
  how: "button" | "key" | "selector";
  /** False when the page's facts are unknown, not known to take a card. */
  takesCard: boolean;
}

const OTHER_SCRIPT_LETTER = /[^\P{L}\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;
/** English, and the tags that say no language was determined. */
const NOT_FOREIGN = new Set(["en", "eng", "und", "mul", "mis", "zxx"]);

export function declaresForeign(lang: string): boolean {
  const primary = /^([a-z]{2,3})(?:[-_]|$)/i.exec(lang.trim())?.[1].toLowerCase();
  return primary !== undefined && !NOT_FOREIGN.has(primary);
}

export function cannotRead(name: string, langs: readonly string[]): boolean {
  const shown = visibleName(name);
  return OTHER_SCRIPT_LETTER.test(shown) || (langs.some(declaresForeign) && /\p{L}/u.test(shown));
}

/** The languages a listed control's document may declare: a frame is known by
 *  its address, and two can share one. */
export function langsOf(ref: Pick<DurableRef, "frameUrl"> & { lang?: string }, page: PageFacts | undefined): string[] {
  if (ref.lang !== undefined) return [ref.lang]; // read from its own document
  if (!page) return [];
  return ref.frameUrl === undefined ? [page.lang] : page.frames.filter((f) => f.url === ref.frameUrl).map((f) => f.lang);
}

/** The unreadable button this call would press on a page that takes card
 *  payment, or may (its facts are unknown); null when there is none. */
export async function unreadButtonOf(action: string, args: Record<string, unknown>, look: PageLook, find: SelectorLook = async () => null, focus?: () => Promise<ControlFacts | null>): Promise<UnreadPress | null> {
  const target = pressTargetOf(action, args);
  if (!target || target.by === "script") return null;
  const { currentRefs: refs, page } = await look();
  if (page && !page.takesCard) return null;

  const found = (label: string | null | undefined, how: UnreadPress["how"] = "button"): UnreadPress | null =>
    label ? { label, how, takesCard: page !== undefined } : null;
  const unread = (r: DurableRef | undefined): r is DurableRef => r !== undefined && cannotRead(r.name, langsOf(r, page)) && isPressed(r);
  const nameOf = (r: DurableRef | undefined): string | null => (unread(r) ? r.name : null);
  /** The pressed control whose name holds the words. When none is listed, the
   *  page may hold one the list lacks (in a shadow root), so it is asked; and
   *  when it cannot say either, the words are judged. */
  const byText = async (words: string): Promise<string | null> => {
    const named = refs.filter((r) => r.name.toLowerCase().includes(words.toLowerCase()) && r.tag !== undefined && isPressed(r));
    if (named.length > 0) return nameOf(named.find(unread));
    const control = /^["']|>>/.test(words) ? null : await find(`text=${words}`);
    if (control && !("text" in control)) return isPressed(control) && cannotRead(control.said ?? control.name, [control.lang]) ? control.name : null;
    return cannotRead(words, page ? [page.lang] : []) ? words : null;
  };

  switch (target.by) {
    case "ref": return found(nameOf(refs.find((r) => r.id === target.ref)));
    case "text": return found(await byText(target.text));
    case "instruction": {
      const act = parseActInstruction(target.instruction, target.value);
      const element = actElement(act, refs);
      if (element) return found(nameOf(element));
      return act.kind === "click" && act.needles.length > 0 ? found(await byText(act.target)) : null;
    }
    // Where the control that has the focus cannot be told, any of them may be it.
    case "focus": {
      const focused = await focus?.();
      if (focused && isPressed(focused)) return found(cannotRead(focused.said ?? focused.name, langsOf(focused, page)) ? focused.name : null, "key");
      return found(nameOf(refs.find((r) => unread(r) && r.role !== "link") ?? refs.find(unread)), "key");
    }
    case "selector": {
      const control = await find(target.selector);
      if (control && "text" in control) return found(await byText(control.text));
      if (control) return found(isPressed(control) && cannotRead(control.said ?? control.name, [control.lang]) ? control.name : null);
      // The page cannot say: the selector may find any control on it.
      return found(declaresForeign(page?.lang ?? "") || cannotRead(target.selector, []) || refs.some(unread) ? target.selector : null, "selector");
    }
  }
}
