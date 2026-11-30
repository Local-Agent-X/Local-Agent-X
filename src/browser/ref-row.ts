/**
 * Which row a control acts on. A page can repeat one control down a list
 * (Thrive's "add variant" + on every product row) with the same identifier on
 * each. The snapshot names each by its row ("add variant (plus circle) ·
 * PROTEIN SYNTHESIS STRAWBERRY", extract-script.ts), and a click on that ref
 * must land on that row's control, not the one nearest where it used to be.
 *
 * Choosing among same-key candidates by distance alone clicked the wrong row:
 * adding an item re-rendered the list, rows shifted, and the + nearest the old
 * point belonged to the next product (2026-11-30, Peach Mango added in place of
 * Strawberry). Both backends now keep only candidates in the named row, and
 * refuse when none is left: the agent re-reads the page instead of guessing.
 *
 * `rowContextInPage` and `rowMatches` run in the page. They close over nothing
 * (their source is spliced into in-page scripts and handed to Playwright's
 * evaluate), and use no free identifier but `document`.
 */

/** The parts of a DOM element and its document these functions read; the
 *  server build has no DOM types. */
interface PageNode { nodeValue: string | null }
interface PageElement extends PageNode {
  parentElement: PageElement | null;
  tagName: string;
  ownerDocument: PageDocument | null;
  contains(other: PageNode): boolean;
}
interface PageDocument { createTreeWalker(root: PageElement, whatToShow: number): { nextNode(): PageNode | null } }
declare const document: PageDocument;

/** The text of the nearest container that has some beyond the control's own:
 *  the row, card or list item the control sits in. Text pieces are joined by
 *  spaces, as a person reads the cells of a row. In-page. */
export function rowContextInPage(el: PageElement): string {
  const spaced = (node: PageElement): string => {
    const pieces: string[] = [];
    const walker = (node.ownerDocument || document).createTreeWalker(node, 4);
    for (let t = walker.nextNode(); t && pieces.length < 40; t = walker.nextNode()) {
      if (el.contains(t)) continue;
      const s = (t.nodeValue || "").trim();
      if (s) pieces.push(s);
    }
    return pieces.join(" ").replace(/\s+/g, " ").trim();
  };
  let node = el.parentElement;
  for (let i = 0; i < 6 && node && node.tagName !== "BODY"; i++) {
    const rest = spaced(node);
    if (rest.length >= 3) return rest.slice(0, 60);
    node = node.parentElement;
  }
  return "";
}

/** Whether a candidate's row is the row the ref named. A long row text may have
 *  been cut, so one that starts the other counts. In-page. */
export function rowMatches(row: string, want: string): boolean {
  const norm = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();
  const a = norm(row);
  const b = norm(want);
  return a === b || (b.length >= 20 && a.length >= 20 && (a.startsWith(b) || b.startsWith(a)));
}

/** The row a ref's name carries: what follows its last " · ", or "". */
export function rowOfName(name: string): string {
  const at = name.lastIndexOf(" · ");
  return at < 0 ? "" : name.slice(at + 3).trim();
}

/** Both in-page functions as script source, bound to these names. */
export const ROW_HELPERS = `
  const rowContext = ${rowContextInPage.toString()};
  const rowMatches = ${rowMatches.toString()};
`;
