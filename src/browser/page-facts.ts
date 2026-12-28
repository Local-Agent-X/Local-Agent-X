/**
 * What a page declares about itself, read from its markup and never from its
 * words: the language of <html lang>, and whether it takes card details.
 *
 * It takes card details when it shows a field whose autocomplete is one of the
 * standard cc-* tokens, or a frame its markup grants the `payment` permission
 * (how a hosted card field is embedded). A checkout with neither (a review step
 * after the card page, a saved card, a redirect to a bank, cash on delivery)
 * reads as taking none. A closed shadow root cannot be looked into.
 *
 * PAGE_FACTS_SOURCE is in-page JavaScript spliced into the frame scan
 * (iframe-detector.ts), so reading it costs no trip of its own.
 */

export interface PageFacts {
  /** <html lang> as the page wrote it, cut to LANG_MAX; "" when it declares none. */
  lang: string;
  /** The page shows a card field or a frame granted payment. */
  takesCard: boolean;
  /** Each frame of the page's own origin the snapshot lists controls from, by
   *  the address a control's `frameUrl` carries, and the language it declares.
   *  Empty on a page that takes no card. */
  frames: Array<{ url: string; lang: string }>;
}

/** The longest language tag kept: the page wrote it, so it is bounded. */
const LANG_MAX = 35;

/** How far down frames and shadow roots are followed. */
const ROOTS_DEEP = 4;

/** Declares `pageFacts(isShown)`; `isShown` is the frame scan's own. */
export const PAGE_FACTS_SOURCE = `
    const pageFacts = (isShown) => {
      const seen = (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && isShown(el);
      };
      const cardField = (el) => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/).some((t) => t.startsWith('cc-'));
      const paymentFrame = (f) => (f.getAttribute('allow') || '').toLowerCase().split(';').some((rule) => {
        const parts = rule.trim().split(/\\s+/);
        return parts[0] === 'payment' && !parts.includes("'none'");
      });
      const docIn = (f) => { try { return f.contentDocument; } catch { return null; /* another origin's frame */ } };
      // The page, its open shadow roots and the frames of its own origin, and
      // theirs in turn, as far down as a control is shown and ${ROOTS_DEEP} levels.
      const takesCard = (root, depth) => {
        if ([...root.querySelectorAll('[autocomplete]')].some((el) => cardField(el) && seen(el))) return true;
        const frames = [...root.querySelectorAll('iframe, frame')].filter(seen);
        if (frames.some(paymentFrame)) return true;
        if (depth === ${ROOTS_DEEP}) return false;
        if (frames.some((f) => { const doc = docIn(f); return !!doc && takesCard(doc, depth + 1); })) return true;
        for (const el of root.querySelectorAll('*')) if (el.shadowRoot && isShown(el) && takesCard(el.shadowRoot, depth + 1)) return true;
        return false;
      };
      // Not documentElement: an image the page names that would answer for it.
      const langOf = (doc) => { const root = doc.querySelector(':root'); return (root && root.getAttribute('lang')) || ''; };
      const takes = takesCard(document, 0);
      const frames = takes ? [...document.querySelectorAll('iframe, frame')].map((f) => ({ url: f.getAttribute('src') || '', doc: docIn(f) })) : [];
      return { lang: langOf(document), takesCard: takes, frames: frames.filter((f) => f.doc).map((f) => ({ url: f.url, lang: langOf(f.doc) })) };
    };`;

/** The scan's answer, checked: null when it is not one. */
export function readPageFacts(raw: unknown): PageFacts | null {
  const facts = raw as Partial<PageFacts> | null | undefined;
  if (typeof facts?.lang !== "string" || typeof facts.takesCard !== "boolean" || !Array.isArray(facts.frames)) return null;
  const lang = (declared: string) => declared.trim().slice(0, LANG_MAX);
  return { lang: lang(facts.lang), takesCard: facts.takesCard, frames: facts.frames.map((f) => ({ url: f.url, lang: lang(f.lang) })) };
}
