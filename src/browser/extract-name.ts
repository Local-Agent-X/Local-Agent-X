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

  /** What a control shows, where that is not what it is announced as; undefined when it is the same. */
  const showsOf = (el, name) => {
    if (/^(?:SELECT|TEXTAREA)$/.test(el.tagName) || (el.tagName === 'INPUT' && !/^(?:submit|button|reset)$/i.test(el.type))) return undefined;
    const shown = String((el.tagName === 'INPUT' ? el.value : el.textContent) || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    return shown && !shown.toLowerCase().startsWith(name.toLowerCase()) ? shown : undefined;
  };

  /** A name as it is listed: on one line, 120 characters at most. */
  const shownName = (name) => name.replace(/\\s+/g, ' ').trim().slice(0, 120);

  /** All of a name that was cut, for whoever judges it; of a very long one its two ends. */
  const wholeName = (name) => {
    const all = name.replace(/\\s+/g, ' ').trim();
    return all.length <= 400 ? all : all.slice(0, 200) + ' … ' + all.slice(-200);
  };

  /** What tells a control with no name from another with none: what it is and holds,
   *  as a number. How it looks at the moment (its class, its style) is not in it. */
  const markOf = (el) => {
    const parts = [el.tagName, el.type || '', ...['id', 'name', 'href', 'onclick', 'formaction'].map((attr) => el.getAttribute(attr) || ''), el.innerHTML || ''].join('|');
    let hash = 2166136261;
    for (let i = 0; i < parts.length; i++) { hash ^= parts.charCodeAt(i); hash = Math.imul(hash, 16777619); }
    return (hash >>> 0).toString(36);
  };

  const plainButton = (el) => (el.tagName === 'BUTTON' || (el.tagName === 'INPUT' && /^(?:button|submit)$/i.test(el.type)) || el.getAttribute('role') === 'button')
    && !el.querySelector('a, button, input, select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="menuitem"], [role="tab"], h1, h2, h3, h4, h5, h6, [role="heading"]');

  /** The control's name, whether any of it was cut off, and then the whole of a button's. */
  function listedName(el, role, styled) {
    // Never let a password's value into the snapshot, whatever autofill put
    // where a name is read from.
    if (el.tagName === 'INPUT' && el.type === 'password') return { name: 'Password', cut: false };
    let wasCut = false;
    const cut = (text, most) => { if (text.length > most) wasCut = true; return text.slice(0, most); };
    const own = computeName(el, cut);
    // A control with no name of its own (an icon, an unlabelled button) is
    // named from its test hook and icon classes, and says which row it acts
    // on: nine identical icons are nine refs, never one.
    let name = own || fallbackName(el, TEST_ID_ATTRS);
    const textless = !(el.textContent || '').trim();
    if (textless && (styled || role === 'button' || role === 'link' || role === 'menuitem')) {
      const row = rowContext(el);
      if (row) name = name ? name + ' · ' + row : row;
    }
    const oneLine = name.replace(/\\s+/g, ' ').trim();
    if (!wasCut && oneLine.length <= 120) return { name, cut: false };
    // Whoever judges the whole name reads its end: on a button that ends in what it
    // does, not on a tile, a row or a link that has a title and a button's words in it.
    return { name, cut: true, whole: !plainButton(el) ? undefined : wholeName(wasCut ? computeName(el, (text) => text) + name.slice(own.length) : name) };
  }
`;
