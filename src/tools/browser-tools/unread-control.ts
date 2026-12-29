/**
 * For a personal agent: the control a click lands on when the app cannot read
 * its whole name (agent-gates.ts asks about it). It may send, delete or pay as
 * well as any other, and the English names that rule goes by do not say. What
 * "cannot read" means is the money card's own reading (unread-button.ts).
 *
 * A link that only goes to another page is left alone (browser/link-leaves.ts).
 * So are fields, checkboxes and menus, and a control with no name. Only clicks
 * are read here: by ref, by selector, by text and by `act`.
 *
 * A click by ref or by text may take another control of the same name: which one
 * depends on the browser, on upper and lower case and on what is drawn. Where
 * several could be meant, one that has to be asked about is enough.
 */
import type { DurableRef } from "../../browser/observation-types.js";
import { hasStableIds } from "../../browser/stable-ids.js";
import { actElement, parseActInstruction } from "./act-instruction.js";
import { pressTargetOf, isPressed } from "./press-target.js";
import { cannotRead, declaresForeign, langsOf, type PageLook, type SelectorLook } from "./unread-button.js";

/** One Greek letter on its own is a sign in an English name ("Δ Changes", "Ω"). */
const GREEK_SIGN = /(?<![\p{L}\p{M}])\p{Script=Greek}(?![\p{L}\p{M}])/u;

/** The money card's reading, but for such a sign on a page that is not foreign. */
export function isUnread(name: string, langs: readonly string[]): boolean {
  return cannotRead(langs.some(declaresForeign) ? name : name.replace(GREEK_SIGN, " "), langs);
}

export interface UnreadControl {
  /** The page's name for it, or the selector when the page cannot say what it finds. */
  label: string;
  named: boolean;
}

/** The unread control this click takes, or may; null when there is none.
 *  `readsWhole` says of a name that its English words are all of it. */
export async function unreadControlOf(
  action: string, args: Record<string, unknown>, look: PageLook, find: SelectorLook, readsWhole: (name: string) => boolean,
): Promise<UnreadControl | null> {
  const target = action === "click" || action === "click_text" || action === "act" ? pressTargetOf(action, args) : null;
  if (!target) return null;
  const { currentRefs: refs, page } = await look();
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

  const unknown = (name: string, langs: readonly string[]) => isUnread(name, langs) && !readsWhole(name);
  const asks = (r: DurableRef) => unknown(r.name, langsOf(r, page)) && isPressed(r) && !r.leaves;
  const named = (label: string | undefined): UnreadControl | null => (label ? { label, named: true } : null);

  const byRef = (ref: DurableRef | undefined) => {
    if (!ref) return null;
    if (!ref.name.trim() || hasStableIds(ref.ids)) return named(asks(ref) ? ref.name : undefined);
    return named(refs.filter((r) => r.id === ref.id || (same(r.name, ref.name) && r.frameUrl === ref.frameUrl)).find(asks)?.name);
  };
  const byText = async (words: string) => {
    const listed = refs.filter((r) => r.name.toLowerCase().includes(words.toLowerCase()));
    const unread = listed.find(asks);
    if (unread) return named(unread.name);
    // The words may also stand in a control the list does not have (a shadow root).
    const drawn = /^["']|>>/.test(words) ? null : await find(`text=${words}`);
    if (drawn && !("text" in drawn)) return named(isPressed(drawn) && !drawn.leaves && unknown(drawn.said ?? drawn.name, [drawn.lang]) ? drawn.name : undefined);
    return named(listed.some(isPressed) || !unknown(words, page ? [page.lang] : []) ? undefined : words);
  };

  switch (target.by) {
    case "ref": return byRef(refs.find((r) => r.id === target.ref));
    case "text": return byText(target.text);
    case "instruction": {
      const act = parseActInstruction(target.instruction, target.value);
      if (act.kind !== "click" || act.needles.length === 0) return null;
      const element = actElement(act, refs);
      return element ? byRef(element) : byText(act.target);
    }
    case "selector": {
      const control = await find(target.selector);
      if (control && "text" in control) return byText(control.text);
      if (control) return named(isPressed(control) && !control.leaves && unknown(control.said ?? control.name, [control.lang]) ? control.name : undefined);
      // The page cannot say: the selector may find any control on it.
      return declaresForeign(page?.lang ?? "") || isUnread(target.selector, []) || refs.some(asks) ? { label: target.selector, named: false } : null;
    }
    default: return null;
  }
}
