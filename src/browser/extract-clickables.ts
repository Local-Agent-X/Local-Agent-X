/**
 * What the snapshot extractor (extract-script.ts) adds for controls that are
 * not marked up as controls: in-page JavaScript source, spliced into
 * EXTRACTOR_SCRIPT, closing over nothing but its arguments.
 *
 * A web app built with Vue, React or Angular often makes a bare icon clickable
 * (`<i class="fa fa-plus-circle" data-cy="add_variant" @click=…>`): no button,
 * no role, no label, its handler attached in code. The extractor listed only
 * marked-up controls, so the agent got no ref for it and nothing to click
 * (Thrive's "add variant" +, 2026-11-29). And a row of identical unlabelled
 * buttons shared one signature and was deduped to its first row.
 *
 * Three answers, each a property of the element alone (the signature invariant
 * in extract-script.ts):
 *   - clickableLooking: an element the page styles as clickable (a pointer
 *     cursor its parent does not set) that has no clickable ancestor already
 *     listed;
 *   - fallbackName: a name made from its test hook and its icon classes, words
 *     spelled with spaces ("delete row (trash)") so the approval rules that read
 *     a control's name (tools/browser-tools/agent-gates.ts) still know a delete
 *     when they see one;
 *   - rowContext: the text of the nearest container that has some, so nine
 *     "add variant" icons are nine refs, each saying which row it is in;
 * plus looksDisabled: aria-disabled, a "disabled" class, or no pointer events.
 */

/** Where the extractor looks for controls that are not marked up as controls. */
export const CLICKABLE_CANDIDATES = "i, svg, img, span, div, li, td, [class*=\"icon\"], [data-testid], [data-test], [data-qa], [data-cy]";

/** Largest box (CSS px, each side) a parent may have to be promoted as the
 *  click target of the icon inside it: a button-sized wrapper, never a row. */
export const PROMOTE_MAX_PX = 120;

/** Largest box (CSS px, each side) an icon has: anything bigger is a card or a
 *  row, and counts as a control only when nothing clickable holds it. */
export const ICON_MAX_PX = 64;

/** How many candidates a document is scanned for: a page of tens of thousands
 *  of divs must not stall the snapshot on a style read for each. */
export const CANDIDATES_MAX = 4000;

export const CLICKABLE_HELPERS = `
  const pointerOf = (el) => {
    try { return el && el.nodeType === 1 && (el.ownerDocument.defaultView || window).getComputedStyle(el).cursor === 'pointer'; } catch { return false; }
  };
  // The element the page treats as the click target: the outermost of a chain
  // of pointer-cursor elements, as long as it stays button-sized.
  const clickTarget = (el) => {
    let target = el;
    let parent = el.parentElement;
    while (parent && pointerOf(parent)) {
      const r = parent.getBoundingClientRect();
      if (r.width > ${PROMOTE_MAX_PX} || r.height > ${PROMOTE_MAX_PX}) break;
      target = parent;
      parent = parent.parentElement;
    }
    return target;
  };
  // An icon: an <i>, an svg or img, an icon class, or a test hook, at most
  // ${ICON_MAX_PX} px a side. A cursor is inherited, so a clickable row gives
  // every icon in it a pointer too: an icon is still its own target, since
  // clicking the row's centre would miss it (Thrive's + at the row's edge).
  const iconLike = (el, testAttrs) => {
    const tag = el.tagName;
    const marked = tag === 'I' || tag === 'svg' || tag === 'SVG' || tag === 'IMG'
      || /icon/i.test((el.getAttribute && el.getAttribute('class')) || '')
      || testAttrs.some((a) => el.hasAttribute && el.hasAttribute(a));
    if (!marked) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.width <= ${ICON_MAX_PX} && r.height <= ${ICON_MAX_PX};
  };
  // Styled clickable, not inside something already listed as a control. A
  // plain span or div counts only when no larger clickable holds it (that one
  // is the control); an icon counts inside a clickable row as well.
  const clickableLooking = (el, listedSelector, testAttrs) => {
    if (!pointerOf(el)) return null;
    const target = clickTarget(el);
    if (!iconLike(el, testAttrs) && pointerOf(target.parentElement)) return null;
    if (target.closest(listedSelector)) return null;
    const r = target.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return target;
  };

  const GENERIC_CLASS = /^(?:fa[srlbd]?|fas|far|fal|fab|fad|icon|icons|ico|glyphicon|material-icons|material-symbols-outlined|mdi|bi|ti|svg-inline--fa|clickable|pointer|cursor-pointer|btn|button|active|selected|disabled|hidden|visible|show|small|large|lg|sm|xs|md|xl|left|right|pull-left|pull-right|float-left|float-right|inline|block|flex|row|col|text|link)$/i;
  const ICON_PREFIX = /^(?:fa|fas|far|fal|fab|fad|icon|ico|glyphicon|mdi|bi|ti|el|ion|ri|gg|lni|feather|ph|bx|bxs|bxl|la|pe-7s|oi|octicon)-/i;
  const words = (s) => s.replace(/[_\\-.:]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\\s+/g, ' ').trim().toLowerCase();
  // A name for a control with none: its test hook, then its icon classes, in
  // words ("add_variant" + "fa-plus-circle" → "add variant (plus circle)").
  const fallbackName = (el, testAttrs) => {
    const parts = [];
    for (const node of [el, ...el.querySelectorAll('[class], [data-testid], [data-test], [data-qa], [data-cy]')].slice(0, 6)) {
      for (const attr of testAttrs) {
        const v = node.getAttribute && node.getAttribute(attr);
        if (v && v.length <= 60 && !parts.includes(words(v))) { parts.push(words(v)); break; }
      }
    }
    const classes = [];
    for (const node of [el, ...el.querySelectorAll('[class]')].slice(0, 6)) {
      const cls = (node.getAttribute && node.getAttribute('class')) || '';
      for (const token of cls.split(/\\s+/)) {
        if (!token || GENERIC_CLASS.test(token) || /\\d{2,}/.test(token) || token.length > 40) continue;
        const bare = token.replace(ICON_PREFIX, '');
        if (bare !== token || /icon|plus|minus|add|remove|delete|trash|edit|pencil|close|times|check|star|heart|arrow|chevron|caret|search|cart|copy|share|download|upload|refresh|sync|eye|gear|cog|menu|bars|ellipsis|more|info|help|question|warning|bell|user|lock|unlock|play|pause|stop/i.test(bare)) {
          const w = words(bare);
          if (w && !classes.includes(w) && !parts.includes(w)) classes.push(w);
        }
      }
    }
    if (parts.length && classes.length) return parts[0] + ' (' + classes.slice(0, 2).join(', ') + ')';
    if (parts.length) return parts[0];
    return classes.slice(0, 2).join(', ');
  };

  // The text of the nearest container that has some beyond the control's own:
  // which row, card or list item this control acts on.
  // Text pieces joined by spaces, as a person reads the cells of a row
  // (textContent runs "CHOCOLATE" and "Protein" together).
  const spacedText = (node, skip) => {
    const pieces = [];
    const walker = (node.ownerDocument || document).createTreeWalker(node, 4);
    for (let t = walker.nextNode(); t && pieces.length < 40; t = walker.nextNode()) {
      if (skip && skip.contains(t)) continue;
      const s = (t.nodeValue || '').trim();
      if (s) pieces.push(s);
    }
    return pieces.join(' ').replace(/\\s+/g, ' ').trim();
  };
  const rowContext = (el) => {
    let node = el.parentElement;
    for (let i = 0; i < 6 && node && node.tagName !== 'BODY'; i++) {
      const rest = spacedText(node, el);
      if (rest.length >= 3) return rest.slice(0, 60);
      node = node.parentElement;
    }
    return '';
  };

  const looksDisabled = (el) => {
    if (el.getAttribute('aria-disabled') === 'true') return true;
    const cls = ' ' + ((el.getAttribute && el.getAttribute('class')) || '') + ' ';
    if (/\\s(?:is-)?disabled\\s/i.test(cls)) return true;
    try { return (el.ownerDocument.defaultView || window).getComputedStyle(el).pointerEvents === 'none'; } catch { return false; }
  };
`;
