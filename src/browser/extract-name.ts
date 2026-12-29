/**
 * What the snapshot calls a control: its role and its name. In-page source, one
 * definition for the scan that lists the controls (extract-script.ts) and for the
 * search that finds a listed one again (ref-fit.ts), which compares names made
 * the same way, cuts included.
 *
 * A long name is cut, and `listedName` says when it was: a cut name is the
 * beginning of the control's name and equals only one cut to the same words.
 *
 * Spliced beside CLICKABLE_HELPERS (extract-clickables.ts), whose `fallbackName`
 * and `rowContext` it uses.
 */
import { TEST_ID_ATTRS } from "./stable-ids.js";

export const NAME_HELPERS = `
  const TEST_ID_ATTRS = ${JSON.stringify(TEST_ID_ATTRS)};
  const interactiveTagMap = {
    BUTTON: 'button', A: 'link', SELECT: 'combobox', TEXTAREA: 'textbox',
  };

  function computeRole(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const t = el.type || 'text';
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'range') return 'slider';
      return 'textbox';
    }
    if (interactiveTagMap[tag]) return interactiveTagMap[tag];
    if (el.getAttribute('contenteditable') === 'true') return 'textbox';
    return '';
  }

  // An element inside a same-origin iframe belongs to the FRAME's document.
  // Resolving its label / id-uniqueness against the main \`document\` (as this
  // extractor used to) looks in the wrong tree entirely: iframe fields lost
  // their label-derived names and never qualified for an id-anchored XPath, so
  // they fell back to an 8-deep index path that rots on the first re-render.
  // That is half of why the Shopventory PO iframe was unaddressable.
  const docOf = (el) => el.ownerDocument || document;

  function computeName(el, cut) {
    // Accessible name per WAI ARIA precedence.
    const doc = docOf(el);
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim();
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const ids = labelledBy.split(/\\s+/);
      const parts = ids.map(id => (doc.getElementById(id) || {}).textContent || '').filter(Boolean);
      if (parts.length) return parts.join(' ').trim();
    }
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      if (el.id) {
        const label = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
        if (label && label.textContent) return cut(label.textContent.trim(), 80);
      }
      if (el.placeholder) return el.placeholder.trim();
      if (el.value && (el.type === 'submit' || el.type === 'button')) return el.value.trim();
      const written = el.getAttribute('name');
      if (written) return written.trim();
    }
    const text = (el.textContent || '').trim().replace(/\\s+/g, ' ');
    if (text) return cut(text, 80);
    const title = el.getAttribute('title');
    if (title) return title.trim();
    const alt = el.getAttribute('alt');
    if (alt) return alt.trim();
    return '';
  }

  /** A name as it is listed: on one line, 120 characters at most. */
  const shownName = (name) => name.replace(/\\s+/g, ' ').trim().slice(0, 120);

  /** The control's name, and whether any of it was cut off. */
  function listedName(el, role, styled) {
    // Never let a password's value into the snapshot, whatever autofill put
    // where a name is read from.
    if (el.tagName === 'INPUT' && el.type === 'password') return { name: 'Password', cut: false };
    let wasCut = false;
    const cut = (text, most) => { if (text.length > most) wasCut = true; return text.slice(0, most); };
    // A control with no name of its own (an icon, an unlabelled button) is
    // named from its test hook and icon classes, and says which row it acts
    // on: nine identical icons are nine refs, never one.
    let name = computeName(el, cut) || fallbackName(el, TEST_ID_ATTRS);
    const textless = !(el.textContent || '').trim();
    if (textless && (styled || role === 'button' || role === 'link' || role === 'menuitem')) {
      const row = rowContext(el);
      if (row) name = name ? name + ' · ' + row : row;
    }
    return { name, cut: wasCut || name.replace(/\\s+/g, ' ').trim().length > 120 };
  }
`;
